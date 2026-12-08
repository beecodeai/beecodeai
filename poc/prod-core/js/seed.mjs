// Build-time seed: produce a migrated PGlite data directory on the build host.
//
// usage: bun run seed.mjs <outDir> <appDir> [tmpDir]
//   appDir must contain bin/dbbridge.js, bin/server-main.js, bin/server.js, node_modules/, drizzle/
//
// x86_64 build host -> arm64 device is fine: a PGlite data dir is architecture independent
// (the POC opened an x86_64 seed on arm64 in 259ms). Producing the seed here is what removes
// initdb's ~950MiB first-start peak on the device.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const out = process.argv[2];
const appDir = process.argv[3];
const tmp = process.argv[4] || path.dirname(out);
if (!out || !appDir) {
  console.error("usage: seed.mjs <outDir> <appDir> [tmpDir]");
  process.exit(2);
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
const bridgeFile = path.join(tmp, "seed-db.json");
fs.rmSync(bridgeFile, { force: true });
const bootstrapCode = process.env.POC_SEED_BOOTSTRAP_CODE;
const password = process.env.POC_SEED_PASSWORD;
if (!bootstrapCode || bootstrapCode.length !== 8) {
  console.error("POC_SEED_BOOTSTRAP_CODE must be exactly 8 characters (seed claims the test owner)");
  process.exit(2);
}
if (!password) {
  console.error("POC_SEED_PASSWORD must be set (password for the seeded test owner)");
  process.exit(2);
}
const conf = process.env.PGLITE_CONF || "shared_buffers=16MB||work_mem=1MB||maintenance_work_mem=8MB||autovacuum=off";
const env = { ...process.env, PGLITE_CONF: conf, PGLITE_BRIDGE_FILE: bridgeFile };
const bun = process.env.BUN || "bun";

function launch(args, extra) {
  return spawn(bun, args, { env: { ...env, ...extra }, stdio: "inherit" });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(250);
  }
  throw new Error("timeout waiting for " + what);
}
async function isReady() {
  try {
    const j = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
    const r = await fetch("http://127.0.0.1:" + j.port + "/ready", { headers: { authorization: "Bearer " + j.token } });
    return r.status === 200;
  } catch (e) {
    return false;
  }
}
async function health() {
  try {
    const r = await fetch("http://127.0.0.1:19631/api/server/health");
    return r.status === 200;
  } catch (e) {
    return false;
  }
}
async function countTables(b) {
  const r = await fetch("http://127.0.0.1:" + b.port + "/query", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + b.token },
    body: JSON.stringify({ sql: "select count(*)::int as n from information_schema.tables where table_schema = 'public'" }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.rows[0].n;
}
function stop(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("exit", resolve);
    child.kill("SIGTERM");
  });
}

const db = launch([path.join(appDir, "bin/dbbridge.js"), out, bridgeFile]);
await waitFor(isReady, 120000, "db bridge ready");
const b = JSON.parse(fs.readFileSync(bridgeFile, "utf8"));
console.log("seed db ready port=" + b.port);

// Same baked-in path the runtime needs: APP/bin/server.js resolves APP/../drizzle.
const drizzleSrc = path.join(appDir, "drizzle");
const drizzleSibling = path.join(path.dirname(path.resolve(appDir)), "drizzle");
if (!fs.existsSync(drizzleSibling) && fs.existsSync(drizzleSrc)) {
  try { fs.symlinkSync(path.resolve(drizzleSrc), drizzleSibling, "dir"); } catch (e) { fs.cpSync(drizzleSrc, drizzleSibling, { recursive: true }); }
}

const seedApp = path.join(tmp, "seed-app");
const srv = launch([path.join(appDir, "bin/server-main.js")], {
  PRODCORE_APP_DIR: seedApp,
  PGLITE_BRIDGE_FILE: bridgeFile,
  BEECODEAI_SERVER_PORT: "19631",
  // Test seed only: claim the owner so the device acceptance can log in. A production seed
  // must leave bootstrap unclaimed and let the real user claim it on first run.
  BEECODEAI_SERVER_BOOTSTRAP_CODE: bootstrapCode,
});
try {
  await waitFor(health, 180000, "server health after migrations");
} catch (e) {
  await stop(srv);
  await stop(db);
  throw e;
}
// Claim the built-in owner for the acceptance run (test seed only; see above).
{
  const boot = await fetch("http://127.0.0.1:19631/api/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ bootstrapCode, password }),
  });
  const bj = await boot.json().catch(() => ({}));
  if (!bj.token) throw new Error("bootstrap failed: " + JSON.stringify(bj).slice(0, 300));
  const login = await fetch("http://127.0.0.1:19631/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: "admin", password }),
  });
  if (login.status !== 200) throw new Error("seed admin login failed: " + login.status);
  console.log("seed owner claimed (admin) and login verified");
}

const tablesBefore = await countTables(b);
if (tablesBefore === 0) throw new Error("server reported healthy but the seed has no tables: migrations did not run");
console.log("migrations applied (" + tablesBefore + " public tables); stopping server and db");
await stop(srv);
await stop(db);

// Reopen once to checkpoint: the migrated WAL can be ~16MiB and is not needed in the seed.
const pgliteEntry = pathToFileURL(path.resolve(appDir, "node_modules/@electric-sql/pglite/dist/index.js")).href;
const { PGlite } = await import(pgliteEntry);
const clean = new PGlite(out, { postgresqlconf: conf.split("||") });
await clean.waitReady;
await clean.query("VACUUM");
await clean.query("CHECKPOINT");
const tables = (await clean.query(
  "select count(*)::int as n from information_schema.tables where table_schema = 'public'",
)).rows[0].n;
await clean.close();
console.log("seed done tables=" + tables + " out=" + out);

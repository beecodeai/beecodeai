// :db managed-process entry: PGlite (PostgreSQL 18.7 WASM) behind a 127.0.0.1 HTTP query bridge.
//
// usage: bun run dbbridge.js <dataDir> <bridgeFile>
//   dataDir    PGlite data directory (the build-time migrated seed)
//   bridgeFile atomically written once ready: {port, token, pid}; <bridgeFile>.log gets logs
//
// The bridge binds 127.0.0.1 only and lets the kernel pick the port (0); every start gets a
// fresh token. :server reads port+token from bridgeFile, so nothing is hard-coded and a
// restarted :db process transparently gets a new endpoint.
import fs from "node:fs";
import path from "node:path";
import { PGlite, types } from "@electric-sql/pglite";

const dataDir = process.argv[2];
const bridgeFile = process.argv[3];
if (!dataDir || !bridgeFile) {
  console.error("usage: dbbridge.js <dataDir> <bridgeFile>");
  process.exit(2);
}
const conf = (process.env.PGLITE_CONF || "shared_buffers=16MB||work_mem=1MB||maintenance_work_mem=8MB||autovacuum=off")
  .split("||")
  .filter(Boolean);
const token = crypto.randomUUID();
fs.mkdirSync(path.dirname(bridgeFile), { recursive: true });
const logFile = bridgeFile + ".log";
const log = (m) => {
  try { fs.appendFileSync(logFile, new Date().toISOString() + " " + m + "\n"); } catch (e) {}
};

// drizzle-orm/node-postgres asks for raw date/time text and parses it as UTC; PGlite would
// parse in device-local time and shift every timestamp. Keep bytea a Buffer too.
const identity = (v) => v;
const bytea = types && types.parsers ? types.parsers[17] : undefined;
const PARSERS = { 1114: identity, 1184: identity, 1082: identity, 1186: identity };
if (typeof bytea === "function") PARSERS[17] = (v) => (v === null ? null : Buffer.from(bytea(v)));

function procLine(file, key) {
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (line.startsWith(key + ":")) return Number(line.slice(key.length + 1).trim().split(/\s+/)[0]) || 0;
    }
  } catch (e) {}
  return 0;
}
const rssMiB = () => Math.round(procLine("/proc/self/status", "VmRSS") / 1024);
function pssMiB() {
  try {
    for (const line of fs.readFileSync("/proc/self/smaps_rollup", "utf8").split("\n")) {
      if (line.startsWith("Pss:")) return Math.round(Number(line.slice(4).trim().split(/\s+/)[0]) / 1024);
    }
  } catch (e) {}
  return 0;
}

log("start pid=" + process.pid + " data=" + dataDir + " conf=" + conf.join(","));

// A previous /restore leaves <dataDir>.restore.tar; load it on the next start, then delete it.
const restoreTar = dataDir + ".restore.tar";
let db;
try {
  if (fs.existsSync(restoreTar)) {
    log("loading restore tar " + restoreTar);
    // PGlite refuses loadDataDir when the target already exists: move the live
    // dir aside, load into a fresh path, then drop the aside copy. On failure put
    // the previous dir back, so a bad tar cannot destroy the only copy.
    const aside = dataDir + ".pre-restore";
    fs.rmSync(aside, { recursive: true, force: true });
    if (fs.existsSync(dataDir)) fs.renameSync(dataDir, aside);
    try {
      db = new PGlite(dataDir, {
        parsers: PARSERS,
        postgresqlconf: conf,
        loadDataDir: new Blob([fs.readFileSync(restoreTar)]),
      });
      await db.waitReady;
      fs.unlinkSync(restoreTar);
      fs.rmSync(aside, { recursive: true, force: true });
      log("restore loaded; tar removed");
    } catch (e) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      if (fs.existsSync(aside)) fs.renameSync(aside, dataDir);
      throw e;
    }
  } else {
    db = new PGlite(dataDir, { parsers: PARSERS, postgresqlconf: conf });
    await db.waitReady;
  }
} catch (e) {
  log("FAILED to open data dir: " + ((e && e.stack) || e));
  process.exit(1);
}
const wasmMiB = Math.round(db.mod.wasmMemory.buffer.byteLength / 1048576);
log("ready wasm=" + wasmMiB + "MiB");

function writeBridge(port) {
  const tmp = bridgeFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({
    port, token, pid: process.pid, dataDir, wasmMiB, startedAt: new Date().toISOString(),
  }));
  fs.renameSync(tmp, bridgeFile);
}

function encodeValue(v) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __b64: Buffer.from(v).toString("base64") };
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return v.toString();
  return v;
}
function decodeParam(v) {
  if (v && typeof v === "object" && typeof v.__b64 === "string") return Buffer.from(v.__b64, "base64");
  return v;
}

let seq = 0;
let tail = Promise.resolve();
function runQuery(req) {
  const my = ++seq;
  const run = async () => {
    try {
      const params = (req.params || []).map(decodeParam);
      const r = await db.query(req.sql, params);
      const rows = r.rows.map((row) => {
        const o = {};
        for (const k of Object.keys(row)) o[k] = encodeValue(row[k]);
        return o;
      });
      return {
        seq: my, rows, fields: r.fields || [], command: r.command || "",
        rowCount: r.affectedRows !== undefined ? r.affectedRows : rows.length,
      };
    } catch (e) {
      return { seq: my, error: { message: (e && e.message) || String(e), code: e && e.code, detail: e && e.detail } };
    }
  };
  const p = tail.then(run, run);
  tail = p.then(() => {}, () => {});
  return p;
}

function authed(req) {
  return req.headers.get("authorization") === "Bearer " + token;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (!authed(req)) return new Response("forbidden", { status: 403 });
    if (req.method === "GET" && url.pathname === "/ready") {
      return Response.json({ ready: true, pid: process.pid });
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ready: true, pid: process.pid, seq, rssMiB: rssMiB(), pssMiB: pssMiB(), wasmMiB, dataDir });
    }
    if (req.method === "POST" && url.pathname === "/query") {
      let body;
      try { body = await req.json(); } catch (e) {
        return Response.json({ error: { message: "bad json", code: "EBADJSON" } }, { status: 400 });
      }
      return Response.json(await runQuery(body));
    }
    if (req.method === "POST" && url.pathname === "/backup") {
      let body;
      try { body = await req.json(); } catch (e) { return Response.json({ error: { message: "bad json" } }, { status: 400 }); }
      if (!body.path) return Response.json({ error: { message: "path required" } }, { status: 400 });
      const file = await db.dumpDataDir("none");
      const buf = Buffer.from(await file.arrayBuffer());
      fs.writeFileSync(body.path, buf);
      return Response.json({ path: body.path, bytes: buf.length });
    }
    if (req.method === "POST" && url.pathname === "/restore") {
      let body;
      try { body = await req.json(); } catch (e) { return Response.json({ error: { message: "bad json" } }, { status: 400 }); }
      if (!body.path || !fs.existsSync(body.path)) {
        return Response.json({ error: { message: "path not found", code: "ENOENT" } }, { status: 400 });
      }
      fs.copyFileSync(body.path, restoreTar);
      return Response.json({ needsRestart: true, restoreTar });
    }
    return new Response("not found", { status: 404 });
  },
});
writeBridge(server.port);
log("listening 127.0.0.1:" + server.port);

const shutdown = async () => {
  log("shutdown");
  try { server.stop(true); } catch (e) {}
  try { await db.close(); } catch (e) {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

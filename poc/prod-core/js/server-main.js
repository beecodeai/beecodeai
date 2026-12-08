// :server managed-process entry: start the real BeeCodeAI Server bundle.
//
// APP = the parent of this script's bin/ directory; logs, artifacts and attachments live
// under it. The Postgres driver is app/node_modules/pg (pg-http.js), which talks to the
// :db process over 127.0.0.1 HTTP.
const fs = require("fs");
const path = require("path");

const binDir = path.dirname(process.argv[1]);
const APP = process.env.PRODCORE_APP_DIR || path.dirname(binDir);
const LOG = path.join(APP, "logs", "server-main.log");
const log = (m) => {
  try { fs.appendFileSync(LOG, new Date().toISOString() + " " + m + "\n"); } catch (e) {}
};
for (const d of ["logs", "artifacts", "artifacts-cache", "attachments"]) {
  try { fs.mkdirSync(path.join(APP, d), { recursive: true }); } catch (e) {}
}

process.env.BEECODEAI_SERVER_DATABASE_URL = process.env.BEECODEAI_SERVER_DATABASE_URL || "postgres://pglite/local";
process.env.BEECODEAI_SERVER_ENV = process.env.BEECODEAI_SERVER_ENV || "dev";
process.env.BEECODEAI_SERVER_PORT = process.env.BEECODEAI_SERVER_PORT || "9630";
process.env.BEECODEAI_SERVER_PUBLIC_URL = process.env.BEECODEAI_SERVER_PUBLIC_URL || "http://127.0.0.1:9630";
process.env.BEECODEAI_SERVER_INTERNAL_URL = process.env.BEECODEAI_SERVER_INTERNAL_URL || "http://127.0.0.1:9630";
process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = path.join(APP, "artifacts");
process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR = path.join(APP, "artifacts-cache");
process.env.BEECODEAI_SERVER_ATTACHMENT_DIR = path.join(APP, "attachments");
process.env.PGLITE_BRIDGE_FILE = process.env.PGLITE_BRIDGE_FILE || path.join(APP, "runtime", "db.json");

// The Server bundle bakes drizzle's default folder as join(import.meta.dirname, "../../drizzle").
// The bundle sits at APP/bin/server.js, so the folder it looks for is APP/../drizzle. Keep the
// app tree self-contained (drizzle lives in APP/drizzle) and expose that sibling path here.
// Do not patch the server source: this task only swaps the pg driver.
const drizzleSrc = path.join(APP, "drizzle");
const drizzleSibling = path.join(path.resolve(APP), "..", "drizzle");
if (!fs.existsSync(drizzleSibling) && fs.existsSync(drizzleSrc)) {
  try {
    fs.symlinkSync(drizzleSrc, drizzleSibling, "dir");
    log("linked " + drizzleSibling + " -> " + drizzleSrc);
  } catch (e) {
    log("drizzle link failed, copying: " + ((e && e.message) || e));
    fs.cpSync(drizzleSrc, drizzleSibling, { recursive: true });
  }
}

log("start pid=" + process.pid + " app=" + APP + " bridge=" + process.env.PGLITE_BRIDGE_FILE);
import("./server.js").then(
  () => log("bundle loaded pid=" + process.pid),
  (e) => { log("FAILED: " + ((e && e.stack) || e)); process.exit(1); },
);

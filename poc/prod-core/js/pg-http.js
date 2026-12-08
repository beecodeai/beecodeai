// node-postgres API over the :db process HTTP bridge.
//
// The build copies this to app/node_modules/pg/index.js, so the Server bundle's
// require("pg") resolves here. It only does two things: turn a query into a POST /query,
// and give PGlite's single connection the pool semantics the Server expects - a FIFO
// lease, so statements from other callers cannot interleave into an open BEGIN..COMMIT.
const fs = require("fs");
const LEASE_WAIT_MS = Number(process.env.PGLITE_LEASE_WAIT_MS || 30000);
const BRIDGE_FILE = process.env.PGLITE_BRIDGE_FILE || "";

let bridge = null;
let bridgeMtime = 0;

function loadBridge(force) {
  if (!BRIDGE_FILE) throw new Error("PGLITE_BRIDGE_FILE is not set");
  const st = fs.statSync(BRIDGE_FILE);
  if (bridge && !force && st.mtimeMs === bridgeMtime) return bridge;
  const j = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
  bridge = { url: "http://127.0.0.1:" + j.port + "/query", token: j.token, pid: j.pid };
  bridgeMtime = st.mtimeMs;
  return bridge;
}

function encodeValue(v) {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __b64: Buffer.from(v).toString("base64") };
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "bigint") return v.toString();
  return v;
}

async function doFetch(b, sql, params) {
  const res = await fetch(b.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + b.token },
    body: JSON.stringify({ sql, params: (params || []).map(encodeValue) }),
  });
  if (res.status === 403) {
    const err = new Error("DB bridge forbidden");
    err.sqlError = true;
    throw err;
  }
  const msg = await res.json();
  if (msg.error) {
    const err = new Error(msg.error.message);
    err.code = msg.error.code;
    err.detail = msg.error.detail;
    err.sqlError = true;
    throw err;
  }
  return msg;
}

async function request(sql, params) {
  let b = loadBridge(false);
  try {
    return await doFetch(b, sql, params);
  } catch (e) {
    if (e && e.sqlError) throw e;
    // :db restarts on a new port and token; re-read once and retry the transport error.
    b = loadBridge(true);
    return await doFetch(b, sql, params);
  }
}

class Client {
  constructor(release) {
    this._release = release;
    this._released = false;
  }
  async query(config, values) {
    let text, params = values, rowMode;
    if (typeof config === "string") text = config;
    else if (config && typeof config === "object") {
      text = config.text;
      if (config.values !== undefined) params = config.values;
      rowMode = config.rowMode;
    }
    const r = await request(text, params);
    let rows = r.rows || [];
    if (rowMode === "array") {
      const names = (r.fields || []).map((f) => f.name);
      rows = rows.map((row) => names.map((n) => row[n]));
    }
    return { rows, rowCount: r.rowCount !== undefined ? r.rowCount : rows.length, fields: r.fields || [], command: r.command || "" };
  }
  release() {
    if (this._released) return;
    this._released = true;
    this._release();
  }
  on() { return this; }
  end() { return Promise.resolve(); }
}

class Pool {
  constructor() {
    this._tail = Promise.resolve();
    this._closed = false;
  }
  _acquire() {
    let release;
    const held = new Promise((res) => { release = res; });
    const prev = this._tail;
    this._tail = held;
    return prev.then(() => () => release());
  }
  async _withLease(fn) {
    let timer;
    const lease = await Promise.race([
      this._acquire(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("PGliteLeaseTimeout")), LEASE_WAIT_MS); }),
    ]);
    clearTimeout(timer);
    try { return await fn(); } finally { lease(); }
  }
  async query(config, values, cb) {
    const promise = this._withLease(() => new Client(() => {}).query(config, values));
    if (typeof cb === "function") {
      promise.then((r) => cb(null, r), (e) => cb(e));
      return undefined;
    }
    return promise;
  }
  async connect() {
    const lease = await this._acquire();
    return new Client(lease);
  }
  async end() { this._closed = true; }
  on() { return this; }
}

module.exports = { Pool, Client };

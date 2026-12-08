// 双进程原型验收客户端：登录 / 任务 / 评论 + WS / 附件 / 并发 / 重启读回。
//
// 用法:
//   BASE=http://127.0.0.1:19630 bun run poc/prod-core/js/accept.mjs
//   BASE=http://127.0.0.1:19630 bun run poc/prod-core/js/accept.mjs --readback <taskId>
//
// 退出码非 0 表示有失败；末尾打印一行 SUMMARY <json> 供证据留档。
const BASE = process.env.BASE || "http://127.0.0.1:19630";
const WS_URL = BASE.replace("http", "ws") + "/api/ws/stream";
const PASSWORD = process.env.POC_PASSWORD;
if (!PASSWORD) {
  console.error("POC_PASSWORD must be set (password of the seeded admin account)");
  process.exit(2);
}
const COMMENT_PREFIX = "ProdCore 验证评论";
const COMMENT = COMMENT_PREFIX + " " + Date.now();

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? null : detail });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (detail ? "  " + detail : ""));
  return ok;
}
function log(...a) { console.log(new Date().toISOString().slice(11, 23), ...a); }

let token = "";
async function rpc(method, params, opts) {
  const started = Date.now();
  const res = await fetch(BASE + "/api/" + method, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(params ?? {}),
    signal: AbortSignal.timeout((opts && opts.timeout) || 60000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, ms: Date.now() - started };
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function login() {
  const r = await rpc("auth/login", { account: "admin", password: PASSWORD });
  check("登录", r.status === 200 && r.body && r.body.token, "status=" + r.status + " ms=" + r.ms);
  if (r.status !== 200 || !r.body.token) throw new Error("login failed: " + JSON.stringify(r.body).slice(0, 300));
  token = r.body.token;
}

async function count() {
  await login();
  const r = await rpc("task/list", {});
  const items = (r.body && r.body.items) || [];
  console.log("COUNT " + items.length + " IDS " + items.map((t) => t.id).join(","));
  finish();
}

async function readback(taskId) {
  await login();
  const ev = await rpc("task/getEvents", { taskId: Number(taskId) });
  const text = JSON.stringify(ev.body);
  check("重启后任务事件仍可读", ev.status === 200 && text.includes(COMMENT_PREFIX), "status=" + ev.status + " ms=" + ev.ms);
  const list = await rpc("task/list", {});
  check("重启后任务列表仍可读", list.status === 200, "status=" + list.status + " ms=" + list.ms);
  finish();
}

async function run() {
  await login();

  const listBefore = await rpc("task/list", {});
  check("任务列表", listBefore.status === 200, "status=" + listBefore.status + " ms=" + listBefore.ms);

  const created = await rpc("task/create", { repoId: 1, title: "ProdCore 验收任务 " + Date.now(), timezone: "Asia/Shanghai" });
  const task = (created.body && created.body.task) || created.body || {};
  const taskId = task.id;
  check("创建任务", created.status === 200 && !!taskId, "status=" + created.status + " taskId=" + taskId + " ms=" + created.ms);
  if (!taskId) throw new Error("no task id");

  const ws = new WebSocket(WS_URL, ["beecodeai.session", "beecodeai.token." + token]);
  const frames = [];
  ws.addEventListener("message", (ev) => frames.push(String(ev.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
    setTimeout(() => reject(new Error("ws open timeout")), 10000);
  });
  ws.send(JSON.stringify({ type: "subscribe-task", requestId: "sub1", taskId, lastEventId: 0 }));
  await sleep(500);

  const comment = await rpc("comment/create", { taskId, content: COMMENT });
  check("创建评论", comment.status === 200, "status=" + comment.status + " ms=" + comment.ms);
  await sleep(1500);
  check("WS 推送评论", frames.some((f) => f.includes("comment")), "frames=" + frames.length);
  ws.close();

  const ev = await rpc("task/getEvents", { taskId });
  check("事件读回评论", ev.status === 200 && JSON.stringify(ev.body).includes(COMMENT_PREFIX), "status=" + ev.status + " ms=" + ev.ms);

  const payload = "ProdCore attachment payload " + new Date().toISOString() + "\n";
  const fd = new FormData();
  fd.set("taskId", String(taskId));
  fd.set("file", new Blob([payload], { type: "text/plain" }), "prodcore-attachment.txt");
  const up = await fetch(BASE + "/api/attachment/upload", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: fd,
  });
  const upText = await up.text();
  let upBody = {};
  try { upBody = JSON.parse(upText); } catch {}
  check("附件上传", up.status === 200 && !!upBody.attachmentRef, "status=" + up.status + " ref=" + upBody.attachmentRef);
  if (upBody.attachmentRef) {
    const urlRes = await rpc("file/createAccessUrl", { ref: upBody.attachmentRef });
    const accessPath = urlRes.body && urlRes.body.accessPath;
    const dl = await fetch(BASE + accessPath);
    const body = await dl.text();
    check("附件下载字节一致", dl.status === 200 && body === payload, "status=" + dl.status + " len=" + body.length);
  }

  const conc = await Promise.all(Array.from({ length: 20 }, () => rpc("task/list", {})));
  const ok = conc.filter((r) => r.status === 200).length;
  const times = conc.map((r) => r.ms).sort((a, b) => a - b);
  check("20 并发 task/list", ok === 20, "ok=" + ok + "/20 p50=" + times[Math.floor(times.length / 2)] + "ms max=" + times[times.length - 1] + "ms");

  console.log("TASK_ID " + taskId);
  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok).length;
  console.log("SUMMARY " + JSON.stringify({ base: BASE, failed, total: results.length, results }));
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv.includes("--count")) {
  count().catch((e) => {
    console.log("FAIL  计数异常  " + ((e && e.message) || e));
    finish();
  });
} else if (process.argv.indexOf("--readback") >= 0) {
  const readbackIndex = process.argv.indexOf("--readback");
  readback(process.argv[readbackIndex + 1]).catch((e) => {
    console.log("FAIL  读回异常  " + ((e && e.message) || e));
    finish();
  });
} else {
  run().catch((e) => {
    console.log("FAIL  执行异常  " + ((e && e.stack) || e));
    finish();
  });
}

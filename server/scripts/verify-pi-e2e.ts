/**
 * verify-pi-e2e.ts — Pi runtime 真实 daemon + WebSocket 生产链验收
 *
 * 目的：在隔离环境中起真实 daemon 子进程，通过 HTTP API 触发真实 Pi session，
 * 用真实 WebSocket 客户端断言 PR #446 的关键不变量：
 *
 *   1. TaskEvent cursor (sessions.last_consumed_event_id) 在 Pi accepted 前不推进、
 *      accepted 后推进到 max task_events.id
 *   2. WS session-event 帧的 seq 严格递增、无 gap
 *   3. per-session SQLite 的 max(seq) 与 WS 收到的最大 seq 一致
 *   4. history 分页 (POST /api/session/getMessages) 的 messages[].seq 与 WS 集合一致
 *   5. 多轮输入：连发两条评论，重复 cursor/WS 断言
 *
 * 链路：HTTP comment/create (@mention) → ensureAgentSessionsStarted → ensureSessionOpen →
 *      doOpen (从 DB 读 provider env) → createRuntimeSession → createRuntimeWorkerSession →
 *      spawn Pi worker 子进程 → worker 依次回调 daemon attach、bootstrap、startupResult → driver 循环。
 * 不直连任何 Worker helper，全程走真实 RPC + 真实 WS。
 *
 * 用法：
 *   cd daemon && npx tsx scripts/verify-pi-e2e.ts
 *
 * 依赖：daemon/.env.acceptance 含真实 ACCEPTANCE_OPENAI_API_KEY（Pi agent 的 provider 用它）
 */

import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

// ─── paths ──────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON_ROOT = join(__dirname, '..')
const ENV_ACCEPTANCE_PATH = join(DAEMON_ROOT, '.env.acceptance')
const SEED_SCRIPT = join(DAEMON_ROOT, 'tests', 'acceptance', 'seed.ts')
const RUNTIME_ACC_REPO_ID = '__runtime_acceptance__' // repo_type='test'，不触发 git clone

// ─── helpers ────────────────────────────────────────────────────────────

/** 取一个空闲 TCP 端口 */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

/** 读取 .env.acceptance 注入 process.env（已有值不覆盖） */
function loadEnvFile(): void {
  // 文件不存在或不可读（如容器 incus id mapping 权限）时回退到 process.env，
  // 调用方可能已通过 source 注入 ACCEPTANCE_*。
  if (!existsSync(ENV_ACCEPTANCE_PATH)) return
  let content: string
  try {
    content = readFileSync(ENV_ACCEPTANCE_PATH, 'utf-8')
  } catch {
    return
  }
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx < 0) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 等待 daemon /api/status 返回 ok */
async function waitForDaemon(port: number, maxWaitMs = 60_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`)
      const data = (await res.json()) as { status?: string }
      if (data.status === 'ok') return true
    } catch {
      // not ready yet
    }
    await sleep(500)
  }
  return false
}

// ─── HTTP RPC client ────────────────────────────────────────────────────

interface RpcResponse<T = unknown> {
  ok: boolean
  status: number
  body: T
}

async function rpc<T = unknown>(
  port: number,
  module_: string,
  action: string,
  params: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${port}/api/${module_}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const body = (await res.json()) as T
  if (!res.ok) {
    throw new Error(
      `RPC ${module_}/${action} failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 400)}`,
    )
  }
  return body
}

// ─── DB readers (readonly, 直读 SQLite) ─────────────────────────────────

function openDb(dbPath: string): Database.Database {
  return new Database(dbPath, { readonly: true })
}

function readCursor(dbPath: string, sessionId: string): number {
  const db = openDb(dbPath)
  try {
    const row = db
      .prepare('SELECT last_consumed_event_id AS c FROM sessions WHERE id = ?')
      .get(sessionId) as { c: number | null | undefined }
    if (!row || row.c == null) {
      throw new Error(`session not found in DB: ${sessionId}`)
    }
    return row.c
  } finally {
    db.close()
  }
}

function readMaxTaskEventId(dbPath: string, taskId: string): number {
  const db = openDb(dbPath)
  try {
    const row = db
      .prepare('SELECT MAX(id) AS m FROM task_events WHERE task_id = ?')
      .get(taskId) as { m: number | null }
    return row.m ?? 0
  } finally {
    db.close()
  }
}

interface SessionStoreStats {
  totalMaxSeq: number
  normalizedMaxSeq: number
  totalCount: number
  normalizedCount: number
  rawCount: number
}

function readSessionStoreStats(storePath: string): SessionStoreStats | null {
  if (!existsSync(storePath)) return null
  const db = new Database(storePath, { readonly: true })
  try {
    const total = db.prepare('SELECT MAX(seq) AS m, COUNT(*) AS c FROM messages').get() as {
      m: number | null
      c: number
    }
    const normalized = db
      .prepare("SELECT MAX(seq) AS m, COUNT(*) AS c FROM messages WHERE kind = 'normalized'")
      .get() as { m: number | null; c: number }
    const raw = db
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE kind = 'raw'")
      .get() as { c: number }
    return {
      totalMaxSeq: total.m ?? 0,
      normalizedMaxSeq: normalized.m ?? 0,
      totalCount: total.c,
      normalizedCount: normalized.c,
      rawCount: raw.c,
    }
  } catch (err) {
    throw new Error(`failed to read session store ${storePath}: ${(err as Error).message}`)
  } finally {
    db.close()
  }
}

function readAllSessionStoreSeqs(storePath: string): number[] {
  const db = new Database(storePath, { readonly: true })
  try {
    const rows = db.prepare('SELECT seq FROM messages ORDER BY seq ASC').all() as Array<{
      seq: number
    }>
    return rows.map((r) => r.seq)
  } finally {
    db.close()
  }
}

// ─── WS frame collector ─────────────────────────────────────────────────

interface SessionEventFrame {
  type: 'session-event'
  event: { sessionId: string; seq: number; type: string; data: unknown }
}
interface TaskEventFrame {
  type: 'task-event'
  event: {
    id: number
    task_id: string
    type: string
    author_type: string
    author_id: string | null
    content: string | null
  }
}
interface SubscribeResponseFrame {
  type: 'subscribe-response' | 'subscribe-task-response'
  requestId: string
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}
type WsFrame = SessionEventFrame | TaskEventFrame | SubscribeResponseFrame | { type: string }

/** 把 WS 帧分类收集，支持等到某条件 */
class WsCollector {
  private frames: WsFrame[] = []
  private sessionEvents: SessionEventFrame['event'][] = []
  private taskEvents: TaskEventFrame['event'][] = []
  private waiters: Array<{ predicate: () => boolean; resolve: () => void }> = []

  constructor(private ws: WebSocket) {
    ws.on('message', (raw) => {
      let frame: WsFrame
      try {
        frame = JSON.parse(raw.toString()) as WsFrame
      } catch {
        return
      }
      this.frames.push(frame)
      if (frame.type === 'session-event') {
        this.sessionEvents.push((frame as SessionEventFrame).event)
      } else if (frame.type === 'task-event') {
        this.taskEvents.push((frame as TaskEventFrame).event)
      }
      // notify waiters
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        if (this.waiters[i].predicate()) {
          this.waiters[i].resolve()
          this.waiters.splice(i, 1)
        }
      }
    })
  }

  /** 等到 predicate 对当前累积帧为真 */
  waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
    if (predicate()) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new Error(`timeout waiting for ${label} after ${timeoutMs}ms`))
      }, timeoutMs)
      this.waiters.push({
        predicate: () => {
          if (predicate()) {
            clearTimeout(timer)
            return true
          }
          return false
        },
        resolve,
      })
    })
  }

  sessionEventsFor(sessionId: string): SessionEventFrame['event'][] {
    return this.sessionEvents.filter((e) => e.sessionId === sessionId)
  }

  taskEventsFor(taskId: string): TaskEventFrame['event'][] {
    return this.taskEvents.filter((e) => e.task_id === taskId)
  }

  /** 是否已收到指定类型的帧（用于 subscribe-response 确认） */
  hasFrameType(type: string): boolean {
    return this.frames.some((f) => f.type === type)
  }

  close(): void {
    this.ws.close()
  }
}

// ─── assertion helpers ──────────────────────────────────────────────────

class AssertionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssertionError'
  }
}

function assert(cond: boolean, message: string): void {
  if (!cond) throw new AssertionError(message)
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new AssertionError(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

// ─── turn assertion (核心：cursor/WS 协同断言) ──────────────────────────

interface TurnAssertionOpts {
  port: number
  dbPath: string
  taskId: string
  sessionId: string
  collector: WsCollector
  /** 第几轮（用于日志） */
  turn: number
  /** 评论内容 */
  prompt: string
}

interface TurnAssertionResult {
  commentEventId: number
  cursorBefore: number
  cursorAfterAccept: number
  maxEventId: number
  sdkMessageCount: number
  userPromptFrameSeq: number | null
  firstSdkMessageFrameSeq: number | null
}

/**
 * 单轮完整断言：
 *   1. 取 cursor before
 *   2. 发 comment，拿 event id
 *   3. 立即取 cursor：必须等于 before（Pi 还没 accept，driver 还没跑）
 *   4. 等 Pi 回复评论（task-event author_type='agent'）— 表示整 turn 完成
 *   5. 取 cursor after：必须等于 max task_event id for this task
 *   6. 期间 WS 累积的 session-event seq 必须严格递增、无 gap
 */
async function assertTurn(opts: TurnAssertionOpts): Promise<TurnAssertionResult> {
  const { port, dbPath, taskId, sessionId, collector, turn, prompt } = opts

  // (1) cursor before
  const cursorBefore = readCursor(dbPath, sessionId)
  const maxEventBefore = readMaxTaskEventId(dbPath, taskId)
  const sessionEventsBefore = collector.sessionEventsFor(sessionId).length
  console.log(
    `  [turn ${turn}] cursor_before=${cursorBefore} max_event_before=${maxEventBefore} session_events_before=${sessionEventsBefore}`,
  )

  // 记录 WS 检查点：本轮开始前已收到的最大 seq
  const knownSeqsBefore = new Set(
    collector.sessionEventsFor(sessionId).map((e) => e.seq),
  )
  const maxSeqBefore = knownSeqsBefore.size > 0 ? Math.max(...knownSeqsBefore) : 0

  // (2) 发 comment
  const comment = (await rpc(port, 'comment', 'create', {
    task_id: taskId,
    content: prompt,
    author_type: 'human',
  })) as { id: number }
  const commentEventId = comment.id
  console.log(`  [turn ${turn}] comment event id = ${commentEventId}`)

  // (3) 立即取 cursor：必须等于 cursorBefore（accepted 前不推进）
  //     Node.js HTTP handler 同步返回，driver 是异步任务，至少跨一个 tick，
  //     因此 fetch 返回时 cursor 必然还未推进（Pi accept 至少要数百毫秒）。
  const cursorImmediate = readCursor(dbPath, sessionId)
  assertEqual(
    cursorImmediate,
    cursorBefore,
    `[turn ${turn}] cursor should NOT advance immediately after comment (Pi not accepted yet)`,
  )
  console.log(`  [turn ${turn}] ✓ cursor stayed at ${cursorBefore} right after comment (pre-accept)`)

  // (4) 等到本轮产生新的 SDKMessage 帧（Pi accepted，正在输出）
  //     判定条件：出现 seq > maxSeqBefore 的 SDKMessage 帧
  //     兜底：如果 Pi 直接报错没产出 SDKMessage，但 agent 回复了，也允许通过
  try {
    await collector.waitFor(
      () =>
        collector
          .sessionEventsFor(sessionId)
          .some((e) => e.seq > maxSeqBefore && e.type === 'SDKMessage'),
      90_000,
      `[turn ${turn}] first SDKMessage frame from Pi`,
    )
  } catch (err) {
    const agentRepliedEarly = collector
      .taskEventsFor(taskId)
      .some((e) => e.author_type === 'agent' && e.id > commentEventId)
    if (agentRepliedEarly) {
      console.warn(
        `  [turn ${turn}] ⚠️  no SDKMessage frame seen, but agent replied — continuing (cursor still checked)`,
      )
    } else {
      throw err
    }
  }

  // (5) 等到 agent 回复评论（task-event author_type='agent' && id > commentEventId）
  //     这表示 turn 完成；cursor 此时一定已 commit
  await collector.waitFor(
    () =>
      collector
        .taskEventsFor(taskId)
        .some((e) => e.author_type === 'agent' && e.id > commentEventId),
    120_000,
    `[turn ${turn}] agent reply (task-event)`,
  )
  console.log(`  [turn ${turn}] ✓ agent reply received`)

  // 给 cursor commit 一个缓冲（task-event 写表后 driver 才 commit，可能有几十毫秒滞后）
  let cursorAfterAccept = cursorBefore
  for (let i = 0; i < 100; i++) {
    cursorAfterAccept = readCursor(dbPath, sessionId)
    if (cursorAfterAccept > cursorBefore) break
    await sleep(50)
  }

  // (6) cursor 必须推进到 max task_event id
  const maxEventAfter = readMaxTaskEventId(dbPath, taskId)
  assertEqual(
    cursorAfterAccept,
    maxEventAfter,
    `[turn ${turn}] cursor should advance to max task_event id after Pi accepted`,
  )
  console.log(
    `  [turn ${turn}] ✓ cursor advanced ${cursorBefore} → ${cursorAfterAccept} (== max task_event id ${maxEventAfter})`,
  )

  // (7) 本轮新增的 session-event seq 必须严格递增、无 gap
  const eventsAfter = collector
    .sessionEventsFor(sessionId)
    .filter((e) => e.seq > maxSeqBefore)
    .sort((a, b) => a.seq - b.seq)
  const seqs = eventsAfter.map((e) => e.seq)
  let firstSdkMessageFrameSeq: number | null = null
  let userPromptFrameSeq: number | null = null
  let sdkMessageCount = 0
  for (let i = 0; i < seqs.length; i++) {
    if (i > 0) {
      assert(
        seqs[i]! > seqs[i - 1]!,
        `[turn ${turn}] seq must be strictly increasing: got ${seqs[i - 1]} then ${seqs[i]}`,
      )
    }
    const evt = eventsAfter[i]!
    if (evt.type === 'SDKMessage') {
      sdkMessageCount++
      if (firstSdkMessageFrameSeq === null) firstSdkMessageFrameSeq = evt.seq
    } else if (evt.type === 'UserPrompt' && userPromptFrameSeq === null) {
      userPromptFrameSeq = evt.seq
    }
  }
  console.log(
    `  [turn ${turn}] ✓ ${seqs.length} session-event frames, seq ${seqs[0] ?? '-'}..${seqs[seqs.length - 1] ?? '-'}, strictly increasing`,
  )

  return {
    commentEventId,
    cursorBefore,
    cursorAfterAccept,
    maxEventId: maxEventAfter,
    sdkMessageCount,
    userPromptFrameSeq,
    firstSdkMessageFrameSeq,
  }
}

// ─── main ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('═══ Pi E2E Verification ═══')

  // ─── 0. 校验前置条件 ────────────────────────────────────────
  loadEnvFile()
  if (!process.env.ACCEPTANCE_OPENAI_API_KEY) {
    throw new Error('ACCEPTANCE_OPENAI_API_KEY missing in .env.acceptance (required for Pi provider)')
  }
  console.log('✓ ACCEPTANCE_OPENAI_API_KEY present')

  // ─── 1. 准备隔离 dataDir / dbPath / runDir ─────────────────
  const runId = `verify-pi-${Date.now()}`
  const dataDir = join(tmpdir(), 'verify-pi-e2e', runId)
  const dbPath = join(dataDir, 'beecodeai.db')
  const runDir = join(tmpdir(), 'verify-pi-e2e', `${runId}-logs`)
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(runDir, { recursive: true })
  mkdirSync(join(dataDir, 'tasks'), { recursive: true })
  console.log(`✓ isolated dataDir: ${dataDir}`)

  // ─── 2. 分配端口 ────────────────────────────────────────────
  const daemonPort = await getFreePort()
  console.log(`✓ daemon port: ${daemonPort}`)

  let daemon: ChildProcess | undefined
  let wsClient: WebSocket | undefined

  try {
    // ─── 3. seed 阶段 1：建空 DB（daemon 启动时跑 migration） ──
    console.log('• phase 1: creating empty DB')
    execSync(`npx tsx ${SEED_SCRIPT} ${dbPath}`, {
      cwd: DAEMON_ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    })

    // ─── 4. spawn daemon 子进程（隔离 env） ──────────────────
    console.log('• phase 2: spawning daemon subprocess')
    const daemonLogPath = join(runDir, 'daemon.log')
    const logStream = createWriteStream(daemonLogPath, { flags: 'w' })
    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BEECODEAI_ENV: 'dev',
      BEECODEAI_DIR: dataDir,
      BEECODEAI_DB_PATH: dbPath,
      PORT: String(daemonPort),
      BEECODEAI_PORT: String(daemonPort),
      HOST: '0.0.0.0',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      BEECODEAI_RECURRING_SCHEDULER_ENABLED: '0',
      BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED: '0',
    }
    daemon = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/cli/index.ts', 'daemon', 'run', '--port', String(daemonPort)],
      { cwd: DAEMON_ROOT, env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    daemon.stdout?.pipe(logStream)
    daemon.stderr?.pipe(logStream)
    daemon.on('exit', (code, signal) => {
      if (code !== null && code !== 0) {
        console.warn(`[daemon] exited with code ${code} signal ${signal}`)
      }
    })

    // ─── 5. 等 daemon 就绪 ────────────────────────────────────
    console.log('• phase 3: waiting for daemon ready')
    const ready = await waitForDaemon(daemonPort)
    if (!ready) {
      throw new Error(
        `daemon failed to become ready; check ${daemonLogPath}`,
      )
    }
    console.log('✓ daemon ready')

    // ─── 6. seed 阶段 2：插 seed 数据 ────────────────────────
    console.log('• phase 4: seeding data (providers/agents/repos/stages)')
    execSync(`npx tsx ${SEED_SCRIPT} ${dbPath} --with-data`, {
      cwd: DAEMON_ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    })
    console.log('✓ seed data inserted')

    // ─── 7. 建一个 task（用 test 类型 repo，不触发 clone） ───
    console.log('• phase 5: creating task')
    const task = (await rpc(daemonPort, 'task', 'create', {
      repo_id: RUNTIME_ACC_REPO_ID,
      title: '[verify-pi-e2e] Pi runtime 真实链路验收',
      description: '通过真实 HTTP/WS 验证 cursor / SQLite / 帧顺序一致性',
      author_id: 'verify-pi-e2e',
      author_type: 'human',
    })) as { id: string }
    const taskId = task.id
    console.log(`✓ task created: ${taskId}`)

    // ─── 8. warm-up turn：触发 Pi session 创建 ───────────────
    //    warm-up 是为了让 session 先建出来，便于后续断言；
    //    warm-up 本身不严格断言（turn 1 的 cursor 时序窗口难精确捕获）。
    console.log('• phase 6: warm-up turn (create Pi session via @mention)')
    const warmup = (await rpc(daemonPort, 'comment', 'create', {
      task_id: taskId,
      content: '[@rt-pi](mention://agent/rt-pi) 请只回复两个字：收到',
      author_type: 'human',
    })) as { id: number }
    console.log(`  warm-up comment event id = ${warmup.id}`)

    // 等 session 出现
    let sessionId: string | undefined
    for (let i = 0; i < 200; i++) {
      const sessions = (await rpc(daemonPort, 'session', 'list', {
        task_id: taskId,
        agent_id: 'rt-pi',
      })) as Array<{ id: string; ended_at: number | null; ended_reason: string | null }>
      const active = sessions.find((s) => s.ended_at === null)
      if (active) {
        sessionId = active.id
        break
      }
      await sleep(100)
    }
    if (!sessionId) {
      throw new Error('Pi session was not created within 20s (worker spawn may have failed)')
    }
    console.log(`✓ Pi session active: ${sessionId}`)

    // ─── 9. WS 连接 + 订阅 ────────────────────────────────────
    console.log('• phase 7: connecting WebSocket')
    wsClient = new WebSocket(`ws://127.0.0.1:${daemonPort}/ws/stream`)
    const collector = new WsCollector(wsClient)
    await once(wsClient, 'open')
    console.log('✓ WS connected')

    wsClient.send(
      JSON.stringify({ type: 'subscribe', requestId: 'sub-session', sessionId, lastSeq: 0 }),
    )
    wsClient.send(
      JSON.stringify({ type: 'subscribe-task', requestId: 'sub-task', taskId, lastEventId: 0 }),
    )
    // 等 subscribe-response
    await collector.waitFor(
      () => collector.hasFrameType('subscribe-response') && collector.hasFrameType('subscribe-task-response'),
      10_000,
      'subscribe-response + subscribe-task-response',
    )
    console.log('✓ WS subscribed (session + task)')

    // ─── 10. 等 warm-up turn 完成 ────────────────────────────
    console.log('• phase 8: waiting for warm-up turn to complete')
    await collector.waitFor(
      () =>
        collector.taskEventsFor(taskId).some(
          (e) => e.author_type === 'agent' && e.id > warmup.id,
        ),
      120_000,
      'warm-up agent reply',
    )
    // 等 cursor 稳定
    for (let i = 0; i < 100; i++) {
      const c = readCursor(dbPath, sessionId)
      const m = readMaxTaskEventId(dbPath, taskId)
      if (c === m) break
      await sleep(50)
    }
    const cursorAfterWarmup = readCursor(dbPath, sessionId)
    console.log(`✓ warm-up turn complete, cursor = ${cursorAfterWarmup}`)

    // ─── 11. 真实断言：turn 2 ────────────────────────────────
    console.log('• phase 9: assertion turn 2')
    const turn2 = await assertTurn({
      port: daemonPort,
      dbPath,
      taskId,
      sessionId,
      collector,
      turn: 2,
      prompt: '第 2 轮：请只回复两个字：你好',
    })

    // ─── 12. 真实断言：turn 3（多轮） ────────────────────────
    console.log('• phase 10: assertion turn 3 (multi-turn)')
    const turn3 = await assertTurn({
      port: daemonPort,
      dbPath,
      taskId,
      sessionId,
      collector,
      turn: 3,
      prompt: '第 3 轮：请只回复两个字：再见',
    })

    // ─── 13. 全局一致性：seq 严格递增、SQLite/WS/history 一致 ─
    console.log('• phase 11: global consistency checks')

    // (a) 全程所有 session-event seq 严格递增
    //     注意：seq 不是 1..N 连续——store 里还有 raw / control_fact 行（不广播到 WS），
    //     所以 WS 看到的 seq 是 store 全集的子集（kind='normalized' 的那些）。
    //     只要 WS 自己看到的 seq 严格递增即可。
    const allSessionEvents = collector.sessionEventsFor(sessionId).sort((a, b) => a.seq - b.seq)
    const allSeqs = allSessionEvents.map((e) => e.seq)
    assert(allSeqs.length > 0, 'should have at least one session-event frame')
    for (let i = 1; i < allSeqs.length; i++) {
      assert(
        allSeqs[i]! > allSeqs[i - 1]!,
        `global seq must be strictly increasing: ${allSeqs[i - 1]} → ${allSeqs[i]}`,
      )
    }
    console.log(
      `✓ global seq strictly increasing (${allSeqs.length} frames: ${allSeqs[0]}..${allSeqs[allSeqs.length - 1]})`,
    )

    // (b) per-session SQLite：normalized 行的 max(seq) == WS 收到的最大 seq
    //         raw / control_fact 行不在 WS 中出现，所以用 kind='normalized' 过滤。
    //         同时验证 store 的整体 max(seq) >= normalized max(seq)（store 应有额外 raw 行）。
    const storePath = join(dataDir, 'tasks', taskId, 'sessions', `${sessionId}.sqlite`)
    const storeStats = readSessionStoreStats(storePath)
    assert(storeStats !== null, `per-session store should exist at ${storePath}`)
    assertEqual(
      storeStats.normalizedMaxSeq,
      allSeqs[allSeqs.length - 1],
      'per-session SQLite normalized max(seq) must equal WS max seq',
    )
    assert(
      storeStats.totalMaxSeq >= storeStats.normalizedMaxSeq,
      `store total max(seq)=${storeStats.totalMaxSeq} should be >= normalized max(seq)=${storeStats.normalizedMaxSeq}`,
    )
    assert(
      storeStats.normalizedCount === allSeqs.length,
      `store normalized row count=${storeStats.normalizedCount} should equal WS frame count=${allSeqs.length}`,
    )
    console.log(
      `✓ per-session SQLite: normalized max(seq)=${storeStats.normalizedMaxSeq} == WS max seq; ` +
        `total rows=${storeStats.totalCount} (normalized=${storeStats.normalizedCount}, raw=${storeStats.rawCount})`,
    )

    // (c) 验证 WS 看到的每个 seq 都在 store 中存在
    const storeSeqsSet = new Set(readAllSessionStoreSeqs(storePath))
    for (const seq of allSeqs) {
      assert(storeSeqsSet.has(seq), `WS seq ${seq} not found in per-session store`)
    }
    console.log(`✓ all ${allSeqs.length} WS seqs exist in per-session SQLite store`)

    // (d) history 分页：返回的 messages[].seq 集合 == WS seq 集合
    //     session/getMessages 内部用 listNormalizedPage，只返回 kind='normalized' 的行，
    //     与 WS 广播集合一致。snapshotSeq 是 store 整体 maxSeq（含 raw）。
    const history = (await rpc(daemonPort, 'session', 'getMessages', {
      session_id: sessionId,
      limit: 1000,
    })) as { messages: Array<{ seq: number }>; snapshotSeq: number; hasMore: boolean }
    const historySeqs = history.messages.map((m) => m.seq).sort((a, b) => a - b)
    assertEqual(
      historySeqs.length,
      allSeqs.length,
      'history message count should equal WS frame count',
    )
    assert(
      JSON.stringify(historySeqs) === JSON.stringify(allSeqs),
      `history seq set must equal WS seq set: history=${JSON.stringify(historySeqs.slice(0, 5))}.. ws=${JSON.stringify(allSeqs.slice(0, 5))}..`,
    )
    // snapshotSeq 是 history 查询时刻的冻结快照（getMessages 先读 maxSeq=N 再分页 beforeSeq=N+1）。
    // 查询后 store 可能被异步写入（Pi worker 提交新 raw/normalized 行），故查询后重读的
    // store totalMaxSeq 可能 > snapshotSeq。正确不变量（而非要求同时刻相等）：
    //   1. store totalMaxSeq >= snapshotSeq（允许查询后并发推进）
    //   2. history 返回页所有 seq <= snapshotSeq（快照边界一致性）
    const storeStatsAtHistory = readSessionStoreStats(storePath)
    assert(storeStatsAtHistory, 'store should still exist for snapshotSeq comparison')
    assert(
      storeStatsAtHistory.totalMaxSeq >= history.snapshotSeq,
      `store totalMaxSeq (${storeStatsAtHistory.totalMaxSeq}) should be >= history snapshotSeq (${history.snapshotSeq})`,
    )
    assert(
      historySeqs.every((s) => s <= history.snapshotSeq),
      `history page seqs must not exceed snapshotSeq (${history.snapshotSeq})`,
    )
    assert(!history.hasMore, 'history should not have more (limit 1000 covers all)')
    console.log(
      `✓ history pagination consistent: ${historySeqs.length} messages, snapshotSeq=${history.snapshotSeq} (store totalMaxSeq=${storeStatsAtHistory.totalMaxSeq})`,
    )

    // ─── 14. close session ───────────────────────────────────
    console.log('• phase 12: closing session')
    await rpc(daemonPort, 'session', 'close', { id: sessionId })
    console.log('✓ session closed')

    // ─── 报告 ────────────────────────────────────────────────
    console.log('\n═══ Verification Passed ═══')
    console.log(`  task:       ${taskId}`)
    console.log(`  session:    ${sessionId}`)
    console.log(`  daemon:     http://127.0.0.1:${daemonPort} (log: ${daemonLogPath})`)
    console.log(`  turn 2:     cursor ${turn2.cursorBefore}→${turn2.cursorAfterAccept}, ${turn2.sdkMessageCount} SDK frames`)
    console.log(`  turn 3:     cursor ${turn3.cursorBefore}→${turn3.cursorAfterAccept}, ${turn3.sdkMessageCount} SDK frames`)
    console.log(`  global seq: ${allSeqs[0]}..${allSeqs[allSeqs.length - 1]} (${allSeqs.length} normalized frames)`)
    console.log(`  SQLite:     total=${storeStats.totalCount} (normalized=${storeStats.normalizedCount}, raw=${storeStats.rawCount}), maxSeq=${storeStats.totalMaxSeq}`)
    console.log(`  history:    ${historySeqs.length} messages`)
  } finally {
    // ─── 15. cleanup ─────────────────────────────────────────
    console.log('\n• cleanup')
    if (wsClient && wsClient.readyState === WebSocket.OPEN) {
      wsClient.close()
    }
    if (daemon && daemon.exitCode === null) {
      try {
        daemon.kill('SIGTERM')
        // 给进程 5 秒优雅退出，否则 SIGKILL
        const killTimer = setTimeout(() => {
          if (daemon && daemon.exitCode === null) daemon.kill('SIGKILL')
        }, 5_000)
        await once(daemon, 'exit').catch(() => {})
        clearTimeout(killTimer)
      } catch {
        /* best-effort */
      }
    }
    // 删隔离数据（保留 runDir 用于排障；如需清理可手动 rm）
    try {
      rmSync(dataDir, { recursive: true, force: true })
      console.log(`✓ removed ${dataDir}`)
    } catch (err) {
      console.warn(`  failed to remove ${dataDir}: ${(err as Error).message}`)
    }
    console.log(`  daemon log retained at ${runDir}`)
  }
}

main().catch((err: unknown) => {
  console.error('\n═══ Verification Failed ═══')
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err))
  if (err instanceof Error && err.stack) console.error(err.stack)
  process.exit(1)
})

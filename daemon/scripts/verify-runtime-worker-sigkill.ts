/**
 * 验证受管 Runtime Worker 在 SIGKILL 故障下的清理与 commit durability。
 *
 * 三个真实进程注入场景（reviewer 强制要求 start + running + closing 全覆盖）：
 *
 *   1. start 阶段 SIGKILL — Runtime startup 进行中杀 Worker 根进程
 *      - Worker 已收到 bootstrap 配置，尚未回报 startupResult
 *      - Worker 在 Runtime startup 中创建了 writer-lease、正在初始化 Runtime SDK
 *      - SIGKILL → startupResult 未完成 → factory catch → supervisor.shutdown → cleanupScope
 *      - 断言：factory reject、cgroup/port/lease 全清理
 *
 *   2. running 阶段 SIGKILL — commit 后立刻杀（原有场景）
 *      - prompt 让 Runtime 输出并 commit
 *      - SIGKILL → supervisor.handleUnexpectedExit → registry.failWorkerSession
 *      - 断言：commit durability（新 reader 可读）、cgroup/port/lease 全清理
 *
 *   3. closing 阶段 SIGKILL — /api/worker/close 进行中杀 Worker 根进程
 *      - Worker 正在处理 /api/worker/close（关闭 Runtime session、写 terminal、释放 lease）
 *      - SIGKILL → /api/worker/close HTTP 失败 → supervisor.shutdown → cleanupScope
 *      - 断言：commit durability、cgroup/port/lease 全清理
 *
 * 环境变量：
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT — cgroup 根路径（/sys/fs/cgroup/... 下）
 *   RUNTIME_WORKER_VERIFY_RUNTIME — `pi`（默认）、`kimicode`、`opencode`、`mimocode`、`goose`、`qwencode`、`codebuddy`、`claude` 或 `codex`
 *   ANTHROPIC_AUTH_TOKEN/BASE_URL/MODEL、OPENAI_API_KEY/BASE_URL/MODEL，或 Antigravity 的
 *   GEMINI_API_KEY/GOOGLE_GEMINI_BASE_URL/GEMINI_MODEL
 *
 * Host（NoopScope）兼容：
 *   guard.fallbackReason !== 'cgroup-ready' 时，跳过 cgroup 路径断言，
 *   Worker PID 改用 /proc 进程扫描（按 --session-id 匹配 cmdline），
 *   进程注入 + lease + reader + port 断言仍然完整执行。
 */
import { strict as assert } from 'node:assert'
import { randomInt, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertManagedRuntimeType,
  type ManagedRuntimeType,
} from '../src/runtime/managed-runtime-manifest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON_ROOT = join(__dirname, '..')

// ─── 环境校验 ────────────────────────────────────────────────────────────

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT ?? ''
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')
const runtimeType = (process.env.RUNTIME_WORKER_VERIFY_RUNTIME ?? 'pi') as ManagedRuntimeType
assertManagedRuntimeType(runtimeType)
const modelApi =
  runtimeType === 'deepseekharness'
    ? ('openai.chat' as const)
    : runtimeType === 'antigravity'
      ? ('google.generative-ai' as const)
      : undefined

// 从 .env.acceptance 加载（如果还没加载）
const envAcceptancePath = join(DAEMON_ROOT, '.env.acceptance')
if (existsSync(envAcceptancePath)) {
  for (const line of readFileSync(envAcceptancePath, 'utf-8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}

// 把 ACCEPTANCE_* 映射为 provider env 变量名（与 seed.ts 默认值一致）
if (
  runtimeType === 'codex' &&
  process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY &&
  !process.env.OPENAI_API_KEY
) {
  assert(
    process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL,
    'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL is required',
  )
  assert(
    process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL,
    'ACCEPTANCE_OPENAI_RESPONSE_MODEL is required',
  )
  process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY
  process.env.OPENAI_BASE_URL = process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL
  process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL
} else if (process.env.ACCEPTANCE_OPENAI_API_KEY && !process.env.OPENAI_API_KEY) {
  assert(process.env.ACCEPTANCE_OPENAI_BASE_URL, 'ACCEPTANCE_OPENAI_BASE_URL is required')
  assert(process.env.ACCEPTANCE_OPENAI_MODEL, 'ACCEPTANCE_OPENAI_MODEL is required')
  process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_API_KEY
  process.env.OPENAI_BASE_URL = process.env.ACCEPTANCE_OPENAI_BASE_URL
  process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_MODEL
}
if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  assert(process.env.ACCEPTANCE_ANTHROPIC_BASE_URL, 'ACCEPTANCE_ANTHROPIC_BASE_URL is required')
  assert(process.env.ACCEPTANCE_ANTHROPIC_MODEL, 'ACCEPTANCE_ANTHROPIC_MODEL is required')
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL = process.env.ACCEPTANCE_ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL
}

let qwenLoopbackServer: ReturnType<typeof createServer> | undefined
let qwenLoopbackRuntimeDir: string | undefined
if (runtimeType === 'qwencode') {
  qwenLoopbackRuntimeDir = mkdtempSync(join(tmpdir(), 'qwencode-sigkill-runtime-'))
  process.env.QWEN_RUNTIME_DIR = qwenLoopbackRuntimeDir
  qwenLoopbackServer = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the request before responding.
    }
    if (request.method !== 'POST' || !request.url?.includes('/chat/completions')) {
      response.writeHead(404)
      response.end('not found')
      return
    }
    const created = Math.floor(Date.now() / 1000)
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    })
    response.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion.chunk',
        created,
        model: 'qwen-sigkill-loopback',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }],
      })}\n\n`,
    )
    response.write(
      `data: ${JSON.stringify({
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion.chunk',
        created,
        model: 'qwen-sigkill-loopback',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      })}\n\n`,
    )
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => qwenLoopbackServer!.listen(0, '127.0.0.1', resolve))
  const qwenLoopbackPort = (qwenLoopbackServer.address() as AddressInfo).port
  process.env.OPENAI_API_KEY = 'qwen-sigkill-loopback-key'
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${qwenLoopbackPort}/v1`
  process.env.OPENAI_MODEL = 'qwen-sigkill-loopback[128k]'
  delete process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.ANTHROPIC_BASE_URL
  delete process.env.ANTHROPIC_MODEL
}

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') ||
        key.startsWith('ANTHROPIC_') ||
        key.startsWith('DEEPSEEK_') ||
        key.startsWith('GEMINI_') ||
        key.startsWith('GOOGLE_GEMINI_')) &&
      // Claude 适配器明确拒绝 OpenAI 兼容配置；验收环境同时带两套变量时按 Runtime 取用。
      !(runtimeType === 'claude' && key.startsWith('OPENAI_')),
  ),
) as Record<string, string>
if (runtimeType === 'opencode' || runtimeType === 'mimocode') {
  providerEnv.OPENCODE_PROVIDER_ID = process.env.OPENCODE_PROVIDER_ID ?? 'acceptance-provider'
}
assert(
  runtimeType === 'codebuddy' ||
    runtimeType === 'claude' ||
    providerEnv.OPENAI_API_KEY ||
    providerEnv.ANTHROPIC_AUTH_TOKEN ||
    (runtimeType === 'antigravity' && providerEnv.GEMINI_API_KEY),
  'OPENAI_API_KEY, ANTHROPIC_AUTH_TOKEN or Antigravity GEMINI_API_KEY is required unless the runtime supports builtin login',
)

// ─── 共享 setup ──────────────────────────────────────────────────────────

const tempRoot = mkdtempSync(join(tmpdir(), 'runtime-worker-sigkill-'))
process.env.BEECODEAI_DIR = tempRoot

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { safeSessionId },
  { sessionStorePath },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/resources/utils'),
  import('../src/services/task-paths'),
])

/** 每个 sessionId 的 worker port（callback server 收到 /ready 时填入） */
const workerPorts = new Map<number, number>()
/** 收到 messageCommitted 的最高水位（per sessionId） */
const committedThrough = new Map<number, number>()
/** 已 dead 的 session ID 列表 */
const deadSessions: number[] = []

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: number
      workerInstanceId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!, body.workerInstanceId)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      workerPorts.set(body.sessionId, body.port!)
      const config = await runtimeWorkerRegistry.bootstrap(
        body.sessionId,
        body.port!,
        body.workerInstanceId,
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(config))
      return
    } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
        body.workerInstanceId,
      )
    } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(
        body.sessionId,
        body.committedThrough!,
        body.workerInstanceId,
      )
      committedThrough.set(body.sessionId, body.committedThrough!)
    } else {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('null')
  } catch (error) {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = (callbackServer.address() as AddressInfo).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard(cgroupRoot)
// 触发环境探测，设置 fallbackReason
await guard.detectEnvironment()
const cgroupReady = guard.fallbackReason === 'cgroup-ready'
if (cgroupReady) {
  console.log(`[setup] cgroup-ready: ${cgroupRoot}`)
} else {
  console.log(
    `[setup] cgroup NOT ready (${guard.fallbackReason}), using NoopScope — cgroup path assertions will be skipped, PID discovery via /proc scan`,
  )
}

const registry = new SessionRegistry({
  idleTimeoutMs: 0,
  onSessionDead: (sid) => deadSessions.push(sid),
})

// ─── helpers ─────────────────────────────────────────────────────────────

/** 在 cgroup.procs 中找 Worker 根 PID（cgroup-ready 时用） */
function findWorkerPidInCgroup(sessionId: number, cgroupPath: string): number | undefined {
  const procsFile = join(cgroupPath, 'cgroup.procs')
  if (!existsSync(procsFile)) return undefined
  const pids = readFileSync(procsFile, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number)
  for (const pid of pids) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (cmd.includes('__internal worker') && cmd.includes(String(sessionId))) return pid
    } catch {
      // 进程可能已退出
    }
  }
  return undefined
}

/** 在 /proc 中按 sessionId 扫描 Worker 根 PID（host NoopScope 时用） */
function findWorkerPidBySessionId(sessionId: number): number | undefined {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === process.pid) continue
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (cmd.includes('__internal worker') && cmd.includes(String(sessionId))) {
        return pid
      }
    } catch {
      // process may have exited
    }
  }
  return undefined
}

/** 统一的 PID 发现：cgroup-ready 用 cgroup.procs，否则用 /proc 扫描 */
function findWorkerPid(sessionId: number, cgroupPath: string): number | undefined {
  if (cgroupReady) {
    return findWorkerPidInCgroup(sessionId, cgroupPath)
  }
  return findWorkerPidBySessionId(sessionId)
}

/** OpenCode-family running fault: kill serve only, leaving the Worker to observe transport death. */
function findManagedServePid(sessionId: number, cgroupPath: string): number | undefined {
  const workerPid = findWorkerPid(sessionId, cgroupPath)
  const pids = cgroupReady ? readCgroupPids(cgroupPath) : workerPid ? descendantPids(workerPid) : []
  const serveCommand = runtimeType === 'mimocode' ? 'mimo' : 'opencode'
  for (const pid of pids) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (cmd.includes(serveCommand) && cmd.includes('serve')) return pid
    } catch {
      // process may have exited
    }
  }
  return undefined
}

function readCgroupPids(cgroupPath: string): number[] {
  const procsFile = join(cgroupPath, 'cgroup.procs')
  return existsSync(procsFile)
    ? readFileSync(procsFile, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number)
    : []
}

/** 残留进程的可读描述：pid + cmdline，用于定位 cgroup 清理失败。 */
function describeCgroupProcesses(cgroupPath: string): string {
  const pids = readCgroupPids(cgroupPath)
  if (pids.length === 0) return 'no processes in cgroup.procs'
  return pids
    .map((pid) => {
      try {
        return `${pid} (${readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() || '<defunct>'})`
      } catch {
        return `${pid} (<exited>)`
      }
    })
    .join(', ')
}

function descendantPids(rootPid: number): number[] {
  const descendants: number[] = []
  const pending = [rootPid]
  while (pending.length > 0) {
    const parent = pending.shift()!
    try {
      const children = readFileSync(`/proc/${parent}/task/${parent}/children`, 'utf8')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      descendants.push(...children)
      pending.push(...children)
    } catch {
      // process may have exited
    }
  }
  return descendants
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms`)
}

let currentSessionId: number | undefined

async function waitForCommitted(storePath: string, timeoutMs: number): Promise<void> {
  await waitFor(
    () => {
      if (!existsSync(storePath)) return false
      const reader = new SessionMessageReader(currentSessionId!, storePath)
      try {
        return reader.maxSeq() > 0
      } finally {
        reader.close()
      }
    },
    timeoutMs,
    'first commit',
  )
}

async function waitForSessionDead(id: number, timeoutMs: number): Promise<void> {
  await waitFor(() => registry.get(id) === undefined, timeoutMs, `session dead: ${id}`)
}

async function isPortAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' })
    return res.status !== undefined
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function verifierSessionId(): number {
  return randomInt(100_000_000, 900_000_000)
}

/** 创建一个场景的 per-session scope（cgroup-ready 时建真 cgroup，否则 NoopScope） */
async function setupScope(sessionId: number): Promise<{
  scope: import('../src/resources/interface').RuntimeResourceScope
  cgroupPath: string
}> {
  const scope = await guard.createScope(sessionId)
  const cgroupPath = join(cgroupRoot, 'sessions', safeSessionId(sessionId))
  return { scope, cgroupPath }
}

/** 断言 Worker 残留全清理：cgroup(如可用) + port + lease。 */
async function assertWorkerCleanedUp(
  cgroupPath: string,
  workerPort: number | undefined,
  storePath: string,
): Promise<void> {
  // cgroup 路径不存在（仅 cgroup-ready 时断言）
  if (cgroupReady) {
    try {
      await waitFor(() => !existsSync(cgroupPath), 10_000, `session cgroup cleanup: ${cgroupPath}`)
    } catch (error) {
      // 失败时把残留进程打出来，否则只能看到「超时」而不知道是谁没退出。
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; remaining: ${describeCgroupProcesses(cgroupPath)}`,
      )
    }
    assert(!existsSync(cgroupPath), `session cgroup remains: ${cgroupPath}`)
  }
  // Worker 端口已死
  if (workerPort !== undefined) {
    const alive = await isPortAlive(workerPort)
    assert(!alive, `worker port ${workerPort} still alive`)
  }
  // writer-lease 不存在（daemon cleanupScope → cleanStaleLease 保证）
  const leasePath = `${storePath}.writer-lease`
  await waitFor(() => !existsSync(leasePath), 10_000, `writer lease cleanup: ${leasePath}`)
  assert(!existsSync(leasePath), `writer lease remains: ${leasePath}`)
}

// ─── 场景 1: start 阶段 SIGKILL ──────────────────────────────────────────

async function scenarioStartSigkill(): Promise<void> {
  const sessionId = verifierSessionId()
  const taskId = randomInt(100_000_000, 900_000_000)
  const workdir = join(tempRoot, 'start', String(sessionId))
  mkdirSync(workdir, { recursive: true })
  currentSessionId = sessionId

  console.log(`\n[scenario 1: start-phase SIGKILL] session=${sessionId}`)
  const { scope, cgroupPath } = await setupScope(sessionId)
  registry.registerPlaceholder(sessionId, { taskId, agentId: 1, runtimeType })
  registry.attachTurnQueue(sessionId)

  // 与 worker 同一路径契约（session-stores/<taskId>/<sessionId>.sqlite），不手拼目录。
  const messageStorePath = sessionStorePath(taskId, sessionId)

  try {
    // 不 await factory — 保持 Runtime startup 进行中
    const factoryPromise = createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId,
      agentId: 1,
      serverUrl: 'http://127.0.0.1:1',
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      workdir,
      context: undefined,
      providerEnv,
      modelApi,
      modelProviderId: runtimeType === 'codex' ? 700_001 : undefined,
      runtimeSessionId: undefined,
      onScopeCleanup: (id) => guard.unregisterScope(id),
      runtimeType,
    })

    // 等 Worker ready（callback server 收到 /ready）
    await waitFor(() => workerPorts.has(sessionId), 30_000, `worker ready for ${sessionId}`)
    const port = workerPorts.get(sessionId)!
    console.log(`  worker bootstrapped on port ${port}, Runtime starting...`)

    // 硬断言：等 Worker 进入 Runtime startup（acquire writer-lease），证明 SIGKILL 打在
    // bootstrap 配置到达 Worker 之后。拿不到 lease 直接 fail。
    const leasePath = `${messageStorePath}.writer-lease`
    await waitFor(
      () => existsSync(leasePath),
      10_000,
      `worker to acquire writer-lease at ${leasePath} (proving Runtime startup entered Worker)`,
    )
    console.log(`  writer-lease acquired at ${leasePath} (Worker in Runtime startup processing)`)

    // SIGKILL Worker 根进程
    const workerPid = findWorkerPid(sessionId, cgroupPath)
    assert(workerPid, `worker root PID not found for ${sessionId}`)
    console.log(`  SIGKILL worker pid=${workerPid}`)
    process.kill(workerPid, 'SIGKILL')

    // factory 应 reject（startupResult 未完成 → supervisor.shutdown → cleanupScope → throw）
    const factoryOutcome = await Promise.race([
      factoryPromise.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      sleep(30_000).then(() => 'timeout' as const),
    ])
    assert(
      factoryOutcome === 'rejected',
      `createRuntimeWorkerSession should reject when worker SIGKILLed during Runtime startup, got: ${factoryOutcome}`,
    )
    console.log('  ✓ factory rejected as expected')

    // 清理断言
    await assertWorkerCleanedUp(cgroupPath, port, messageStorePath)
    console.log('  ✓ cgroup/port/lease all cleaned up')

    console.log(`[scenario 1] PASSED`)
  } finally {
    if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
    guard.unregisterScope(sessionId)
  }
}

// ─── 场景 2: running 阶段 SIGKILL（原有） ────────────────────────────────

async function scenarioRunningSigkill(): Promise<void> {
  const sessionId = verifierSessionId()
  const taskId = randomInt(100_000_000, 900_000_000)
  const workdir = join(tempRoot, 'run', String(sessionId))
  mkdirSync(workdir, { recursive: true })
  currentSessionId = sessionId

  console.log(`\n[scenario 2: running-phase SIGKILL] session=${sessionId}`)
  const { scope, cgroupPath } = await setupScope(sessionId)
  registry.registerPlaceholder(sessionId, { taskId, agentId: 1, runtimeType })
  registry.attachTurnQueue(sessionId)

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId,
      agentId: 2,
      serverUrl: 'http://127.0.0.1:1',
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      workdir,
      context: undefined,
      providerEnv,
      modelProviderId: runtimeType === 'codex' ? 700_001 : undefined,
      runtimeSessionId: undefined,
      onScopeCleanup: (id) => guard.unregisterScope(id),
      runtimeType,
    })
    const messageStorePath = worker.messageStorePath
    registry.openWorkerSession({
      sessionId,
      taskId,
      agentId: 2,
      runtimeType,
      runtimeSession: worker.handle,
      messageStorePath,
    })
    await worker.activate()
    const port = workerPorts.get(sessionId)
    assert(port, 'worker port not reported')

    // Prompt the managed Runtime so the Worker emits and commits output.
    const promptResult = await worker.handle.prompt({
      inputId: 'evt:verify-sigkill-first',
      text: 'Reply with the single word OK and nothing else.',
    })
    assert.equal(
      promptResult.disposition,
      'accepted',
      `${runtimeType} rejected prompt: ${JSON.stringify(promptResult)}`,
    )
    await waitForCommitted(messageStorePath, 60_000)
    console.log(`  ${runtimeType} committed first message`)

    // OpenCode-family runtimes have a second process boundary: kill serve itself and require
    // the adapter to persist a fatal result/terminal. Other runtimes kill the Worker root.
    const hasManagedServe = runtimeType === 'opencode' || runtimeType === 'mimocode'
    const targetPid = hasManagedServe
      ? findManagedServePid(sessionId, cgroupPath)
      : findWorkerPid(sessionId, cgroupPath)
    assert(
      targetPid,
      hasManagedServe ? `${runtimeType} serve PID not found` : 'worker root PID not found',
    )
    const targetCommand = readFileSync(`/proc/${targetPid}/cmdline`, 'utf8').replaceAll('\0', ' ')
    assert(
      !hasManagedServe ||
        (targetCommand.includes('serve') &&
          (runtimeType === 'mimocode'
            ? targetCommand.includes('mimo')
            : targetCommand.includes('opencode'))),
      `refusing to SIGKILL non-serve PID ${targetPid}: ${targetCommand}`,
    )
    console.log(
      `  SIGKILL ${hasManagedServe ? `${runtimeType} serve` : 'worker'} pid=${targetPid}: ${targetCommand}`,
    )
    process.kill(targetPid, 'SIGKILL')

    // 杀 serve 时，仍存活的 Worker 写 dead terminal 并由 projector 移除 registry entry。
    // 杀 Worker 根时，supervisor 直接 fail session；Worker 已死，不能要求它再落 terminal。
    await waitForSessionDead(sessionId, 30_000)
    console.log(`  ✓ session removed after ${hasManagedServe ? 'dead terminal' : 'worker exit'}`)

    // commit durability：新 readonly reader 读已提交消息
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeq = reader.maxSeq()
    const normalizedTypes = reader.listNormalizedAfter(0).map((m) => m.contentType)
    const terminal = reader
      .listAfter(0, maxSeq)
      .find(
        (message) =>
          message.kind === 'normalized' &&
          message.contentType === 'SessionTerminated' &&
          (message.content as { reason?: unknown })?.reason === 'dead',
      )
    reader.close()
    assert(maxSeq > 0, 'no durable messages after SIGKILL')
    assert(normalizedTypes.includes('user_prompt'), 'user_prompt not durable after SIGKILL')
    if (hasManagedServe) assert(terminal, 'server SIGKILL did not persist a dead session terminal')
    console.log(`  ✓ commit durability verified (maxSeq=${maxSeq})`)

    // 清理断言
    await assertWorkerCleanedUp(cgroupPath, port, messageStorePath)
    console.log('  ✓ cgroup/port/lease all cleaned up')

    console.log(`[scenario 2] PASSED`)
  } finally {
    if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
    guard.unregisterScope(sessionId)
  }
}

// ─── 场景 3: closing 阶段 SIGKILL ────────────────────────────────────────

async function scenarioClosingSigkill(): Promise<void> {
  const sessionId = verifierSessionId()
  const taskId = randomInt(100_000_000, 900_000_000)
  const workdir = join(tempRoot, 'close', String(sessionId))
  mkdirSync(workdir, { recursive: true })
  currentSessionId = sessionId

  console.log(`\n[scenario 3: closing-phase SIGKILL] session=${sessionId}`)
  const { scope, cgroupPath } = await setupScope(sessionId)
  registry.registerPlaceholder(sessionId, { taskId, agentId: 1, runtimeType })
  registry.attachTurnQueue(sessionId)

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId,
      agentId: 3,
      serverUrl: 'http://127.0.0.1:1',
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      workdir,
      context: undefined,
      providerEnv,
      modelProviderId: runtimeType === 'codex' ? 700_001 : undefined,
      runtimeSessionId: undefined,
      onScopeCleanup: (id) => guard.unregisterScope(id),
      runtimeType,
    })
    const messageStorePath = worker.messageStorePath
    registry.openWorkerSession({
      sessionId,
      taskId,
      agentId: 3,
      runtimeType,
      runtimeSession: worker.handle,
      messageStorePath,
    })
    await worker.activate()
    const port = workerPorts.get(sessionId)
    assert(port, 'worker port not reported')

    // Send a long prompt so the Runtime stays mid-turn while /api/worker/close is in flight.
    // A short prompt may finish before SIGKILL can be injected.
    const promptResult = await worker.handle.prompt({
      inputId: 'evt:verify-sigkill-long',
      text: 'Write a detailed essay about the history of computing. At least 300 words. Take your time and be thorough.',
    })
    assert.equal(
      promptResult.disposition,
      'accepted',
      `${runtimeType} rejected prompt: ${JSON.stringify(promptResult)}`,
    )
    await waitForCommitted(messageStorePath, 60_000)
    console.log(`  ${runtimeType} committed first message, still generating output...`)

    // Wait for committed output to confirm the Runtime is mid-turn.
    await sleep(1_000)
    const beforeReader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeqBefore = beforeReader.maxSeq()
    beforeReader.close()
    assert(maxSeqBefore > 0, 'no messages committed before /api/worker/close')

    // 不 await close() — /api/worker/close 并行进行。
    // worker.handle.close() 内部链路：close() → request() → supervisor.shutdown() →
    // performShutdown() → await closeRequest() → await fetch('/api/worker/close')。
    // 整条链路到 fetch() 都是同步的，closePromise 返回时 HTTP 刚发出，Worker 还活着。
    // 因此零 sleep 直接 SIGKILL，保证 Worker 在处理 /api/worker/close（或刚收到 /api/worker/close）时被杀。
    const closePromise = worker.handle.close()
    console.log('  /api/worker/close dispatched (HTTP in flight), injecting SIGKILL immediately...')

    // 零 sleep — 立即找 PID 并 SIGKILL
    const workerPid = findWorkerPid(sessionId, cgroupPath)
    assert(workerPid, 'worker root PID not found before SIGKILL')
    // 确认进程还活着（process.kill with signal 0 = existence check）
    process.kill(workerPid, 0)
    console.log(`  SIGKILL worker pid=${workerPid} (mid-/api/worker/close)`)
    process.kill(workerPid, 'SIGKILL')

    // close 与 SIGKILL 竞态：HTTP response 可先于 kill 到达，也可能被 kill 中断；
    // 两种获胜顺序都合法，关键是不能超时且所有已提交事实/资源均收束。
    const closeOutcome = await Promise.race([
      closePromise.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      sleep(30_000).then(() => 'timeout' as const),
    ])
    assert(
      closeOutcome !== 'timeout',
      'close() timed out after Worker SIGKILL during /api/worker/close',
    )
    console.log(`  ✓ close/SIGKILL race settled: ${closeOutcome}`)

    // commit durability：新 readonly reader 读已提交消息（/api/worker/close 中断不丢已 commit 数据）
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeqAfter = reader.maxSeq()
    const normalizedTypes = reader.listNormalizedAfter(0).map((m) => m.contentType)
    reader.close()
    assert(
      maxSeqAfter >= maxSeqBefore,
      `commit regression: before=${maxSeqBefore} after=${maxSeqAfter}`,
    )
    assert(
      normalizedTypes.includes('user_prompt'),
      'user_prompt not durable after mid-/api/worker/close SIGKILL',
    )
    console.log(
      `  ✓ commit durability verified (maxSeq before=${maxSeqBefore} after=${maxSeqAfter})`,
    )

    // 清理断言
    await assertWorkerCleanedUp(cgroupPath, port, messageStorePath)
    console.log('  ✓ cgroup/port/lease all cleaned up')

    console.log(`[scenario 3] PASSED`)
  } finally {
    if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
    guard.unregisterScope(sessionId)
  }
}

// ─── main ────────────────────────────────────────────────────────────────

const results: Array<{ name: string; ok: boolean; error?: string }> = []

async function runScenario(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
    console.error(
      `[scenario ${name}] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    )
    if (error instanceof Error && error.stack) console.error(error.stack)
  }
}

try {
  await runScenario('start-sigkill', scenarioStartSigkill)
  await runScenario('running-sigkill', scenarioRunningSigkill)
  await runScenario('closing-sigkill', scenarioClosingSigkill)
} finally {
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  if (qwenLoopbackServer) {
    await new Promise<void>((resolve) => qwenLoopbackServer!.close(() => resolve()))
  }
  if (qwenLoopbackRuntimeDir) rmSync(qwenLoopbackRuntimeDir, { recursive: true, force: true })
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log('\n═══ Summary ═══')
for (const r of results) {
  console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ` — ${r.error}`}`)
}
const allPassed = results.every((r) => r.ok)
console.log(
  allPassed
    ? '\nAll scenarios PASSED'
    : `\n${results.filter((r) => !r.ok).length} scenario(s) FAILED`,
)
process.exit(allPassed ? 0 : 1)

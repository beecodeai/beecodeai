/**
 * 验证 Pi Worker 在 SIGKILL 故障下的清理与 commit durability。
 *
 * 任务规格要求：commit 后立刻 SIGKILL，已提交消息完整可读；
 * Worker crash 后无残留 cgroup/port/reader/writer lease。
 *
 * 场景（VM 真实 cgroup + 真实进程跑）：
 *   1. spawn Worker → prompt 让 Pi 输出并 commit
 *   2. commit 后立刻 SIGKILL Worker 根进程
 *   3. 断言：新 readonly reader 能读到已提交消息（commit durability）
 *   4. 断言：session cgroup 不存在、Worker 监听端口已死、writer-lease 不存在
 *
 * 环境变量：PI_WORKER_VERIFY_CGROUP_ROOT + ANTHROPIC_AUTH_TOKEN/BASE_URL/MODEL
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cgroupRoot = process.env.PI_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'PI_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
assert(
  providerEnv.OPENAI_API_KEY || providerEnv.ANTHROPIC_AUTH_TOKEN,
  'OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN is required',
)

const tempRoot = mkdtempSync(join(tmpdir(), 'pi-worker-sigkill-'))
process.env.BEECODEAI_DIR = tempRoot
const sessionId = `sigkill-${randomUUID()}`
const taskId = `sigkill-task-${process.pid}`
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createPiWorkerRuntimeSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { safeSessionId },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/pi-worker-runtime'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/resources/utils'),
])

let workerPort: number | undefined
const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: string
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/runtimeWorker/ready') {
      runtimeWorkerRegistry.reportReady(body.sessionId, body.port!)
      workerPort = body.port
    } else if (request.url === '/api/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(body.sessionId, body.committedThrough!)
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
const deadSessions: string[] = []
const registry = new SessionRegistry({
  idleTimeoutMs: 0,
  onSessionDead: (sid) => deadSessions.push(sid),
})
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])
const scope = await guard.createScope(sessionId)
assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
const cgroupPath = join(cgroupRoot, `session-${safeSessionId(sessionId)}`)
let messageStorePath: string | undefined

try {
  const worker = await createPiWorkerRuntimeSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId: 'pi-sigkill-verifier',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId: undefined,
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId: 'pi-sigkill-verifier',
    runtimeType: 'pi',
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()
  assert(workerPort, 'worker port not reported')

  // 1. prompt 让 Pi 输出并 commit。
  const promptResult = await worker.handle.prompt({
    text: 'Reply with the single word OK and nothing else.',
  })
  assert(
    promptResult.disposition === 'started-turn' || promptResult.disposition === 'steered-turn',
    `Pi rejected prompt: ${JSON.stringify(promptResult)}`,
  )
  // 等 commit（SQLite 有消息）
  await waitForCommitted(sessionId, messageStorePath, 60_000)

  // 2. SIGKILL Worker 根进程。
  const workerPid = findWorkerPid(cgroupPath)
  assert(workerPid, 'worker root PID not found in cgroup')
  process.kill(workerPid, 'SIGKILL')

  // 3. 等 supervisor handleUnexpectedExit → registry.failWorkerSession → session dead。
  await waitForSessionDead(registry, sessionId, 30_000)
  assert(deadSessions.includes(sessionId), 'registry did not report session dead after SIGKILL')

  // 4a. commit durability：新 readonly reader 读已提交消息。
  const reader = new SessionMessageReader(sessionId, messageStorePath)
  const maxSeq = reader.maxSeq()
  const normalizedTypes = reader.listNormalizedAfter(0).map((m) => m.contentType)
  reader.close()
  assert(maxSeq > 0, 'no durable messages after SIGKILL')
  assert(normalizedTypes.includes('user_prompt'), 'user_prompt not durable after SIGKILL')

  // 4b. 清理断言：cgroup、端口、writer-lease 均不存在。
  assert(!existsSync(cgroupPath), `session cgroup remains after SIGKILL: ${cgroupPath}`)
  const portAlive = await isPortAlive(workerPort)
  assert(!portAlive, `worker port ${workerPort} still alive after SIGKILL`)
  const leasePath = `${messageStorePath}.writer-lease`
  assert(!existsSync(leasePath), `writer lease remains after SIGKILL: ${leasePath}`)

  console.log(
    JSON.stringify({
      ok: true,
      sessionId,
      workerPid,
      maxSeq,
      normalizedTypes,
      deadReported: deadSessions.includes(sessionId),
    }),
  )
} finally {
  if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

function findWorkerPid(path: string): number | undefined {
  const pids = readFileSync(join(path, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
  for (const pid of pids) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      if (cmd.includes('worker-entry')) return pid
    } catch {
      // 进程可能已退出
    }
  }
  return undefined
}

async function waitForCommitted(id: string, storePath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(id, storePath)
    const seq = reader.maxSeq()
    reader.close()
    if (seq > 0) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('timed out waiting for first commit')
}

async function waitForSessionDead(
  reg: SessionRegistry,
  id: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (reg.get(id) === undefined) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for session dead: ${id}`)
}

async function isPortAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' })
    return res.status !== undefined
  } catch {
    return false
  }
}

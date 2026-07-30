import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON_ROOT = join(__dirname, '..')

// 与 acceptance:test 一致，从本地受忽略的凭据文件加载；显式环境优先。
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

if (process.env.ACCEPTANCE_OPENAI_API_KEY && !process.env.OPENAI_API_KEY) {
  process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_API_KEY
  process.env.OPENAI_BASE_URL =
    process.env.ACCEPTANCE_OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
  process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_MODEL || 'deepseek-v4-pro[1m]'
}
if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL =
    process.env.ACCEPTANCE_ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic'
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL || 'deepseek-v4-pro[1m]'
}

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')
const runtimeType = process.env.RUNTIME_WORKER_VERIFY_RUNTIME ?? 'pi'
assert(
  runtimeType === 'pi' ||
    runtimeType === 'kimicode' ||
    runtimeType === 'opencode' ||
    runtimeType === 'goose',
  'RUNTIME_WORKER_VERIFY_RUNTIME must be pi, kimicode, opencode, or goose',
)
const verifyGooseCrash = process.env.RUNTIME_WORKER_VERIFY_GOOSE_CRASH === '1'
const verifyReadyFailure = process.env.RUNTIME_WORKER_VERIFY_READY_FAILURE === '1'

// Goose creates ACP sessions and applies the system prompt locally; the child
// crash verifier intentionally never prompts a model, so a sentinel provider
// envelope is sufficient on hosts without acceptance credentials.
if (
  runtimeType === 'goose' &&
  (verifyGooseCrash || verifyReadyFailure) &&
  !process.env.OPENAI_API_KEY
) {
  process.env.OPENAI_API_KEY = 'goose-worker-verifier-no-model-call'
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9'
  process.env.OPENAI_MODEL = 'gpt-4o-mini[128k]'
}

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
if (runtimeType === 'opencode') {
  providerEnv.OPENCODE_PROVIDER_ID = process.env.OPENCODE_PROVIDER_ID ?? 'acceptance-provider'
}
assert(
  providerEnv.OPENAI_API_KEY || providerEnv.ANTHROPIC_AUTH_TOKEN,
  'OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN is required',
)

const tempRoot = mkdtempSync(join(tmpdir(), 'pi-worker-runtime-'))
process.env.BEECODEAI_DIR = tempRoot
const sessionId = `verify-${randomUUID()}`
const taskId = `verify-task-${process.pid}`
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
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

const pauseReadyBeforeStart = (runtimeType === 'goose' && verifyGooseCrash) || verifyReadyFailure
let releaseReadyGate!: () => void
let readyGateReleased = false
const readyGate = new Promise<void>((resolve) => {
  releaseReadyGate = () => {
    if (readyGateReleased) return
    readyGateReleased = true
    resolve()
  }
})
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
      workerPort = body.port
      if (pauseReadyBeforeStart) await readyGate
      runtimeWorkerRegistry.reportReady(body.sessionId, body.port!)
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
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])
const scope = await guard.createScope(sessionId)
assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
const cgroupPath = join(cgroupRoot, 'sessions', safeSessionId(sessionId))

let messageStorePath: string | undefined
let preStartTree: Array<{ pid: number; cgroup: string; command: string }> = []
let workerPromise: Promise<Awaited<ReturnType<typeof createRuntimeWorkerSession>>> | undefined
let workerStarted = false
try {
  workerPromise = createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId: `${runtimeType}-worker-verifier`,
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId: undefined,
    onScopeCleanup: (id) => guard.unregisterScope(id),
    runtimeType,
  })
  if (pauseReadyBeforeStart) {
    await waitFor(() => workerPort !== undefined, 10_000, 'Worker ready callback before /start')
    preStartTree = (await waitForPids(cgroupPath, 1, 10_000)).map((pid) => ({
      pid,
      cgroup: readCgroup(pid),
      command: readCommand(pid),
    }))
    assert(
      preStartTree.some(({ command }) => command.includes('worker-entry')),
      `Worker root missing before /start: ${JSON.stringify(preStartTree)}`,
    )
    assert(
      preStartTree.every(({ command }) => !command.includes('goose acp')),
      `Goose ACP existed before /start: ${JSON.stringify(preStartTree)}`,
    )
    if (verifyReadyFailure) {
      // Inject assertion failure: throw after Worker is attached but before /start
      releaseReadyGate()
      throw new Error('INJECTED_READY_GATE_ASSERTION_FAILURE')
    }
    releaseReadyGate()
  }
  const worker = await workerPromise
  workerStarted = true
  messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId: `${runtimeType}-worker-verifier`,
    runtimeType,
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()

  const idlePids = await waitForPids(cgroupPath, runtimeType === 'kimicode' ? 1 : 2, 10_000)
  if (runtimeType === 'goose' && verifyGooseCrash) {
    const processTree = idlePids.map((pid) => ({
      pid,
      cgroup: readCgroup(pid),
      command: readCommand(pid),
    }))
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(
      processTree.every((process) => process.cgroup === expectedCgroup),
      `process escaped session cgroup: ${JSON.stringify(processTree)}`,
    )
    const goosePid = processTree.find(
      ({ command }) => command.includes('goose') && command.includes('acp'),
    )?.pid
    assert(goosePid, `Goose ACP child PID not found: ${JSON.stringify(processTree)}`)
    console.log(`SIGKILL Goose ACP child pid=${goosePid}`)
    process.kill(goosePid, 'SIGKILL')

    await waitFor(() => registry.get(sessionId) === undefined, 30_000, 'Goose crash cleanup')
    assert(!existsSync(cgroupPath), `session cgroup remains after Goose SIGKILL: ${cgroupPath}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Worker writer lease remains')
    assert(workerPort, 'Worker did not report a control port')
    await waitFor(asyncPortClosed(workerPort), 10_000, 'Worker control port close')
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    const normalizedTypes = reader.listNormalizedAfter(0).map((message) => message.contentType)
    reader.close()
    assert(
      normalizedTypes.includes('session_terminated'),
      `Goose SIGKILL did not persist dead terminal: ${JSON.stringify(normalizedTypes)}`,
    )
    const rawProcessDied = messages.some(
      (message) =>
        message.kind === 'raw' &&
        message.contentType === 'error' &&
        JSON.stringify(message.content).includes('process_died'),
    )
    const deadControlFact = messages.some(
      (message) =>
        message.kind === 'raw' &&
        message.contentType === 'control_fact' &&
        JSON.stringify(message.content).includes('"session-terminal"') &&
        JSON.stringify(message.content).includes('"dead"'),
    )
    assert(rawProcessDied, 'Goose SIGKILL did not persist raw process_died output')
    assert(deadControlFact, 'Goose SIGKILL did not persist dead control fact')
    console.log(
      JSON.stringify({
        ok: true,
        runtimeType,
        scenario: 'goose-acp-child-sigkill',
        goosePid,
        preStartTree,
        processTree,
        normalizedTypes,
        rawProcessDied,
        deadControlFact,
      }),
    )
  } else {
    const promptResult = await worker.handle.prompt({
      text: 'Use the bash tool now to run exactly: sleep 10. Do not answer before running it.',
    })
    assert(
      promptResult.disposition === 'started-turn' || promptResult.disposition === 'steered-turn',
      `${runtimeType} rejected verification prompt: ${JSON.stringify(promptResult)}`,
    )
    const toolPids = await waitForPids(cgroupPath, 3, 30_000)
    const processTree = toolPids.map((pid) => ({
      pid,
      cgroup: readCgroup(pid),
      command: readCommand(pid),
    }))
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(
      processTree.every((process) => process.cgroup === expectedCgroup),
      `process escaped session cgroup: ${JSON.stringify(processTree)}`,
    )
    const stats = await scope.stats()
    await worker.handle.interrupt()
    await registry.close(sessionId)

    assert(!existsSync(cgroupPath), `session cgroup remains after close: ${cgroupPath}`)
    assert(
      !existsSync(`${messageStorePath}.writer-lease`),
      'Worker writer lease remains after close',
    )
    if (runtimeType === 'opencode') {
      assert(
        !existsSync(join(tempRoot, 'opencode-v2-configs', sessionId)),
        'OpenCode V2 config dir remains after close',
      )
    }
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeq = reader.maxSeq()
    const normalizedTypes = reader.listNormalizedAfter(0).map((message) => message.contentType)
    reader.close()
    assert(maxSeq > 0, 'Worker wrote no durable messages')
    assert(normalizedTypes.includes('user_prompt'), 'Worker did not persist the user prompt')
    assert(normalizedTypes.includes('session_terminated'), 'Worker did not persist final terminal')

    console.log(
      JSON.stringify({
        ok: true,
        runtimeType,
        sessionId,
        runtimeSessionId: worker.handle.runtimeSessionId,
        idlePids,
        processTree,
        stats: {
          memoryPeak: stats.memoryPeak,
          cpuUsageUsec: stats.cpuUsageUsec,
          pidsCurrent: stats.pidsCurrent,
        },
        maxSeq,
        normalizedTypes,
      }),
    )
  }
} catch (err) {
  const isInjectedFailure =
    err instanceof Error && err.message === 'INJECTED_READY_GATE_ASSERTION_FAILURE'
  if (isInjectedFailure) {
    console.log('Caught injected ready-gate assertion failure, verifying cleanup...')
  }
  if (!isInjectedFailure) throw err
} finally {
  // A failed pre-start assertion must not strand the ready HTTP handler.
  releaseReadyGate()
  if (!workerStarted && workerPromise) {
    let factoryError: unknown
    const pendingWorker = await workerPromise.catch((err) => {
      factoryError = err
      return undefined
    })
    if (pendingWorker) {
      if (!messageStorePath) messageStorePath = pendingWorker.messageStorePath
      await pendingWorker.abort()
    }
    // Propagate factory error so verifier fails non-zero
    if (factoryError && verifyReadyFailure) {
      const msg = factoryError instanceof Error ? factoryError.message : String(factoryError)
      console.error(`Factory error during ready-failure verification: ${msg}`)
      process.exitCode = 1
    }
  }
  if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))

  // Post-finally verification for ready failure mode
  if (verifyReadyFailure) {
    let readyFailureOk = true
    const errors: string[] = []
    if (!workerPort) {
      readyFailureOk = false
      errors.push('Worker did not report a control port')
    }
    if (!messageStorePath) {
      readyFailureOk = false
      errors.push('messageStorePath not captured')
    }
    let portClosed = true
    if (workerPort) {
      try {
        await fetch(`http://127.0.0.1:${workerPort}/input`, { method: 'POST' })
        portClosed = false
      } catch {
        portClosed = true
      }
    } else {
      portClosed = false
    }
    if (!portClosed) {
      readyFailureOk = false
      errors.push(`Worker port ${workerPort} not closed`)
    }
    const cgroupCleaned = !existsSync(cgroupPath)
    if (!cgroupCleaned) {
      readyFailureOk = false
      errors.push(`cgroup remains: ${cgroupPath}`)
    }
    const leaseCleaned = messageStorePath ? !existsSync(`${messageStorePath}.writer-lease`) : false
    if (!leaseCleaned) {
      readyFailureOk = false
      errors.push('Writer lease remains')
    }
    assert(workerPort, 'Worker did not report a control port before failure')
    assert(messageStorePath, 'messageStorePath was not captured from worker factory')
    assert(portClosed, 'Worker port not closed after ready failure')
    assert(cgroupCleaned, 'Session cgroup not cleaned after ready failure')
    assert(leaseCleaned, 'Writer lease not cleaned after ready failure')
    console.log(
      JSON.stringify({
        ok: readyFailureOk,
        scenario: 'ready-gate-assertion-failure',
        preStartTree,
        portClosed,
        cgroupCleaned,
        leaseCleaned,
        messageStorePath,
        workerPort,
        errors: errors.length > 0 ? errors : undefined,
      }),
    )
  }

  rmSync(tempRoot, { recursive: true, force: true })
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms`)
}

async function waitForPids(path: string, minimum: number, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pids = readFileSync(join(path, 'cgroup.procs'), 'utf8')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
    if (pids.length >= minimum) return pids
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${minimum} processes in ${path}`)
}

function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    .split('\n')
    .find((value) => value.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

function readCommand(pid: number): string {
  return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
}

function asyncPortClosed(port: number): () => Promise<boolean> {
  return async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' })
      return false
    } catch {
      return true
    }
  }
}

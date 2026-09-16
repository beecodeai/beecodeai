/** Real concurrent Claude Worker environment, settings, MCP, workdir, and cleanup verifier. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const daemonRoot = join(import.meta.dirname, '..')
const acceptancePath = join(daemonRoot, '.env.acceptance')
if (existsSync(acceptancePath)) {
  for (const line of readFileSync(acceptancePath, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 0) continue
    const key = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}
if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  assert(process.env.ACCEPTANCE_ANTHROPIC_BASE_URL, 'ACCEPTANCE_ANTHROPIC_BASE_URL is required')
  assert(process.env.ACCEPTANCE_ANTHROPIC_MODEL, 'ACCEPTANCE_ANTHROPIC_MODEL is required')
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL = process.env.ACCEPTANCE_ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL
}
if (process.env.ACCEPTANCE_OPENAI_API_KEY && !process.env.OPENAI_API_KEY) {
  assert(process.env.ACCEPTANCE_OPENAI_BASE_URL, 'ACCEPTANCE_OPENAI_BASE_URL is required')
  assert(process.env.ACCEPTANCE_OPENAI_MODEL, 'ACCEPTANCE_OPENAI_MODEL is required')
  process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_API_KEY
  process.env.OPENAI_BASE_URL = process.env.ACCEPTANCE_OPENAI_BASE_URL
  process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_MODEL
}

const providerBase = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>

const tempRoot = mkdtempSync(join(tmpdir(), 'claude-worker-isolation-'))
process.env.BEECODEAI_DIR = join(tempRoot, 'beecodeai')
const originalPath = process.env.PATH ?? ''
const originalSeedCanary = process.env.BEECODEAI_WORKER_SEED_CANARY
const daemonSeedCanary = randomUUID()
const daemonPathCanary = join(tempRoot, 'daemon-path-canary')
process.env.BEECODEAI_WORKER_SEED_CANARY = daemonSeedCanary
process.env.PATH = `${daemonPathCanary}:${originalPath}`

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { safeSessionId },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/resources/utils'),
])

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      const config = await runtimeWorkerRegistry.bootstrap(body.sessionId, body.port!)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(config))
      return
    } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
      )
    } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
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
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}`)

const guard = new ResourceGuard(cgroupRoot)
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const activeWorkerSessionIds = new Set<string>()

interface OpenWorkerResult {
  sessionId: string
  messageStorePath: string
  marker: string
  agentId: string
  taskId: string
  workdir: string
  activeCloseBoundary?: number
}

async function openWorker(label: 'A' | 'B'): Promise<OpenWorkerResult> {
  const sessionId = randomUUID()
  const agentId = `claude-isolation-agent-${label}`
  const taskId = `claude-isolation-task-${label}`
  const marker = `CLAUDE-SETTINGS-${label}-${randomUUID()}`
  const workdir = join(tempRoot, `workdir-${label}`)
  mkdirSync(workdir, { recursive: true })
  mkdirSync(join(workdir, '.claude'), { recursive: true })
  writeFileSync(
    join(workdir, '.claude', 'settings.local.json'),
    JSON.stringify({ env: { CLAUDE_SESSION_MARKER: marker } }),
  )
  writeFileSync(
    join(workdir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        beecode_verifier: {
          command: process.execPath,
          args: [join(daemonRoot, 'scripts', 'fixtures', 'claude-mcp-server.mjs')],
        },
      },
    }),
  )

  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])
  const scope = await guard.createScope(sessionId)
  assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId,
    workdir,
    context: undefined,
    providerEnv: providerBase,
    runtimeSessionId: undefined,
    runtimeType: 'claude',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId,
    runtimeType: 'claude',
    runtimeSession: worker.handle,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  activeWorkerSessionIds.add(sessionId)
  return {
    sessionId,
    messageStorePath: worker.messageStorePath,
    marker,
    agentId,
    taskId,
    workdir,
  }
}

async function closeWorker(sessionId: string): Promise<void> {
  try {
    if (registry.get(sessionId)) await registry.close(sessionId)
  } finally {
    activeWorkerSessionIds.delete(sessionId)
  }
}

let result: Record<string, unknown> | undefined
try {
  const workerA = await openWorker('A')
  const workerB = await openWorker('B')
  process.env.PATH = originalPath

  const entryA = registry.get(workerA.sessionId)
  const entryB = registry.get(workerB.sessionId)
  assert(entryA && entryB, 'concurrent Claude Worker registry entries missing')
  assert.notEqual(entryA.session.runtimeSessionId, entryB.session.runtimeSessionId)

  await Promise.all([
    entryA.session.prompt({
      inputId: 'evt:verify-claude-isolation-a1',
      text: 'Use mcp__beecode_verifier__session_probe now. Reply with the exact tool response only.',
    }),
    entryB.session.prompt({
      inputId: 'evt:verify-claude-isolation-b1',
      text: 'Use mcp__beecode_verifier__session_probe now. Reply with the exact tool response only.',
    }),
  ])
  await Promise.all([waitForProbe(workerA, workerB.marker), waitForProbe(workerB, workerA.marker)])

  const cgroupA = join(cgroupRoot, 'sessions', safeSessionId(workerA.sessionId))
  const cgroupB = join(cgroupRoot, 'sessions', safeSessionId(workerB.sessionId))
  assert(existsSync(cgroupA), `session A cgroup missing: ${cgroupA}`)
  assert(existsSync(cgroupB), `session B cgroup missing: ${cgroupB}`)
  assert.notEqual(cgroupA, cgroupB)
  assertWorkerRootEnvironmentIsolated(cgroupA)
  assertWorkerRootEnvironmentIsolated(cgroupB)
  workerA.activeCloseBoundary = readMaxSeq(workerA)
  workerB.activeCloseBoundary = readMaxSeq(workerB)

  await Promise.all([
    entryA.session.prompt({
      inputId: 'evt:verify-claude-isolation-a2',
      text: 'You must use the Bash tool now to execute exactly: sleep 30. Do not reply before it finishes.',
    }),
    entryB.session.prompt({
      inputId: 'evt:verify-claude-isolation-b2',
      text: 'You must use the Bash tool now to execute exactly: sleep 30. Do not reply before it finishes.',
    }),
  ])
  await Promise.all([
    waitForSleepProcess(cgroupA, workerA.sessionId),
    waitForSleepProcess(cgroupB, workerB.sessionId),
  ])
  await Promise.all([closeWorker(workerA.sessionId), closeWorker(workerB.sessionId)])
  await waitFor(() => !existsSync(cgroupA) && !existsSync(cgroupB), 10_000, 'Claude cgroup cleanup')
  assert.equal(activeWorkerSessionIds.size, 0)
  const finalWatermarks = [assertDurableClose(workerA), assertDurableClose(workerB)]

  result = {
    ok: true,
    scenarios: [
      'concurrent-provider-settings-isolation',
      'daemon-seed-login-profile-isolation',
      'identity-workdir-isolation',
      'mcp-process-isolation',
      'separate-cgroups',
      'concurrent-active-close',
      'durable-close-cleanup',
    ],
    sessions: [workerA.sessionId, workerB.sessionId],
    finalWatermarks,
  }
} finally {
  process.env.PATH = originalPath
  if (originalSeedCanary === undefined) delete process.env.BEECODEAI_WORKER_SEED_CANARY
  else process.env.BEECODEAI_WORKER_SEED_CANARY = originalSeedCanary
  for (const sessionId of [...activeWorkerSessionIds])
    await closeWorker(sessionId).catch(() => undefined)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log(JSON.stringify(result))

async function waitForProbe(worker: OpenWorkerResult, forbiddenMarker: string): Promise<void> {
  await waitFor(
    () => {
      const text = readStoredMessages(worker)
      if (registry.get(worker.sessionId)?.status === 'turn-error') {
        throw new Error(`Claude session ${worker.sessionId} entered turn-error`)
      }
      return (
        text.includes(worker.marker) &&
        text.includes(worker.workdir) &&
        !text.includes(forbiddenMarker)
      )
    },
    90_000,
    `Claude session probe ${worker.sessionId}`,
  )
  await waitFor(() => registry.get(worker.sessionId)?.status === 'idle', 10_000, 'projector idle')
}

function readStoredMessages(worker: OpenWorkerResult): string {
  if (!existsSync(worker.messageStorePath)) return '[]'
  const reader = new SessionMessageReader(worker.sessionId, worker.messageStorePath)
  try {
    return JSON.stringify(reader.listAfter(0, reader.maxSeq()))
  } finally {
    reader.close()
  }
}

function assertWorkerRootEnvironmentIsolated(cgroupPath: string): void {
  const pids = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(Number)
  const workerPid = pids.find((pid) =>
    readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').includes('worker-entry'),
  )
  assert(workerPid, `Worker root missing from ${cgroupPath}`)
  const environment = readFileSync(`/proc/${workerPid}/environ`, 'utf8').split('\0')
  assert(!environment.includes(`BEECODEAI_WORKER_SEED_CANARY=${daemonSeedCanary}`))
  assert(
    !environment.some((entry) => entry.startsWith('PATH=') && entry.includes(daemonPathCanary)),
  )
  assert(!environment.some((entry) => entry.startsWith('ACCEPTANCE_')))
  assert(!environment.some((entry) => entry.startsWith('DEEPSEEK_')))
  assert(!environment.some((entry) => entry.startsWith('ANTHROPIC_AUTH_TOKEN=')))
  assert(!environment.some((entry) => entry.startsWith('ANTHROPIC_API_KEY=')))
  assert(!environment.some((entry) => entry.startsWith('OPENAI_API_KEY=')))
  assert(!environment.some((entry) => entry.startsWith('CLAUDE_CODE_OAUTH_TOKEN=')))
}

async function waitForSleepProcess(cgroupPath: string, sessionId: string): Promise<void> {
  await waitFor(
    () =>
      readCgroupPids(cgroupPath).some((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, 'utf8')
            .replaceAll('\0', ' ')
            .includes('sleep 30')
        } catch {
          return false
        }
      }),
    30_000,
    `active Claude Bash descendant ${sessionId}`,
  )
}

function readCgroupPids(cgroupPath: string): number[] {
  return readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(Number)
}

function assertDurableClose(worker: OpenWorkerResult): number {
  assert(!existsSync(`${worker.messageStorePath}.writer-lease`), 'writer lease leaked after close')
  const reader = new SessionMessageReader(worker.sessionId, worker.messageStorePath)
  try {
    const maxSeq = reader.maxSeq()
    const messages = reader.listAfter(0, maxSeq)
    const activeCloseMessages = messages.filter(
      (message) => message.seq > (worker.activeCloseBoundary ?? 0),
    )
    const resultMessages = activeCloseMessages.filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'sdk_message') return false
      return (message.content as { type?: unknown })?.type === 'result'
    })
    const turnTerminals = activeCloseMessages.filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'control_fact') return false
      return (message.content as { type?: unknown })?.type === 'TurnEnded'
    })
    const terminals = messages.filter(
      (message) => message.kind === 'normalized' && message.contentType === 'session_terminated',
    )
    assert.equal(
      resultMessages.length,
      1,
      `active close lost an SDK result for ${worker.sessionId}`,
    )
    assert.equal(
      turnTerminals.length,
      1,
      `active close lost a turn terminal for ${worker.sessionId}`,
    )
    assert.equal(terminals.length, 1, `expected one durable terminal for ${worker.sessionId}`)
    assert.equal(
      terminals[0]?.seq,
      maxSeq,
      `terminal is not final watermark for ${worker.sessionId}`,
    )
    return maxSeq
  } finally {
    reader.close()
  }
}

function readMaxSeq(worker: OpenWorkerResult): number {
  const reader = new SessionMessageReader(worker.sessionId, worker.messageStorePath)
  try {
    return reader.maxSeq()
  } finally {
    reader.close()
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timeout waiting for ${label}`)
}

/** Real Codex rollout compatibility verification: local-to-worker and worker-to-local resume. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IRuntimeSession } from '../src/runtime/interface'

const __dirname = dirname(fileURLToPath(import.meta.url))
const envAcceptancePath = join(__dirname, '..', '.env.acceptance')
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
if (process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY && !process.env.OPENAI_API_KEY) {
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
}

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) => value !== undefined && key.startsWith('OPENAI_'),
  ),
) as Record<string, string>
assert(providerEnv.OPENAI_API_KEY, 'OPENAI_API_KEY is required')

const tempRoot = mkdtempSync(join(tmpdir(), 'codex-worker-resume-'))
process.env.BEECODEAI_DIR = tempRoot
process.env.CODEX_HOME = join(tempRoot, 'codex-home')
mkdirSync(process.env.CODEX_HOME, { recursive: true })
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { buildCodexArgs, buildThreadResumeParams, buildThreadStartParams, parseCodexConfig },
  { createClient },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/runtime/codex/config'),
  import('codex-app-server-client'),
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

async function openWorker(runtimeSessionId?: string): Promise<{
  daemonSessionId: string
  runtimeSessionId: string
  commands: string[]
  handle: IRuntimeSession
  messageStorePath: string
}> {
  const daemonSessionId = `codex-resume-${randomUUID()}`
  const taskId = `codex-resume-task-${process.pid}`
  registry.registerPlaceholder(daemonSessionId)
  registry.attachTurnQueue(daemonSessionId, [])
  const scope = await guard.createScope(daemonSessionId)
  let worker: Awaited<ReturnType<typeof createRuntimeWorkerSession>>
  try {
    worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId: daemonSessionId,
      taskId,
      agentId: 'codex-resume-verifier',
      workdir,
      context: undefined,
      providerEnv,
      modelProviderId: 700_001,
      runtimeSessionId,
      runtimeType: 'codex',
      onScopeCleanup: (id) => guard.unregisterScope(id),
    })
  } catch (error) {
    registry.discardOpeningSession(daemonSessionId)
    throw error
  }
  registry.openWorkerSession({
    sessionId: daemonSessionId,
    taskId,
    agentId: 'codex-resume-verifier',
    runtimeType: 'codex',
    runtimeSession: worker.handle,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  activeWorkerSessionIds.add(daemonSessionId)

  const cgroupPath = join(cgroupRoot, 'sessions', daemonSessionId)
  assert(existsSync(cgroupPath), `Codex Worker cgroup missing: ${cgroupPath}`)
  const pids = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
  const commands = pids.map((pid) =>
    readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(),
  )
  assert(
    commands.some((command) => command.includes('worker-entry')),
    'Worker root missing',
  )
  assert(
    commands.some((command) => command.includes('codex') && command.includes('app-server')),
    'codex app-server missing from Worker cgroup',
  )
  return {
    daemonSessionId,
    runtimeSessionId: worker.handle.runtimeSessionId,
    commands,
    handle: worker.handle,
    messageStorePath: worker.messageStorePath,
  }
}

async function closeWorker(sessionId: string): Promise<void> {
  try {
    await registry.close(sessionId)
  } finally {
    activeWorkerSessionIds.delete(sessionId)
  }
}

async function withLocalClient<T>(
  run: (client: Awaited<ReturnType<typeof createClient>>) => Promise<T>,
) {
  const config = parseCodexConfig(providerEnv)
  const client = await createClient({
    clientInfo: { name: 'beecodeai-local-resume-verifier', version: '0.1.0' },
    cwd: workdir,
    env: { ...process.env, CODEX_API_KEY: config.apiKey },
    args: buildCodexArgs({
      appServerProviderId: 'beecodeai',
      trustedProjectPath: workdir,
      baseUrl: config.baseUrl,
      model: config.model,
    }),
    capabilities: { experimentalApi: true },
  })
  try {
    return await run(client)
  } finally {
    await client.close()
  }
}

async function runWorkerTurn(
  worker: {
    daemonSessionId: string
    handle: IRuntimeSession
    messageStorePath: string
  },
  prompt: string,
  expectedText: string,
): Promise<void> {
  const result = await worker.handle.prompt({ inputId: 'evt:verify-codex-resume', text: prompt })
  assert.equal(
    result.disposition,
    'accepted',
    `Codex Worker rejected prompt: ${JSON.stringify(result)}`,
  )
  await waitFor(
    () => countWorkerTurnEnded(worker.daemonSessionId, worker.messageStorePath) >= 1,
    90_000,
    'Worker turn terminal',
  )
  assert(
    storedWorkerAssistantContains(worker.daemonSessionId, worker.messageStorePath, expectedText),
    `Worker assistant output did not contain ${expectedText}: ${readWorkerMessages(worker.daemonSessionId, worker.messageStorePath)}`,
  )
}

async function runLocalTurn(
  client: Awaited<ReturnType<typeof createClient>>,
  threadId: string,
  prompt: string,
  expectedText: string,
): Promise<void> {
  let sawExpectedAssistant = false
  let sawTerminal = false
  const unsubscribe = client.onNotification((notification) => {
    const value = notification as {
      method?: string
      params?: { threadId?: string; item?: { type?: string }; turn?: { id?: string } }
    }
    if (value.params?.threadId !== threadId) return
    if (
      value.method === 'item/completed' &&
      value.params.item?.type === 'agentMessage' &&
      JSON.stringify(value.params.item).includes(expectedText)
    ) {
      sawExpectedAssistant = true
    }
    if (value.method === 'turn/completed') sawTerminal = true
  }) as unknown as (() => void) | undefined
  try {
    await client.turn.start({
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    })
    await waitFor(
      () => sawExpectedAssistant && sawTerminal,
      90_000,
      `local assistant output and terminal containing ${expectedText}`,
    )
  } finally {
    unsubscribe?.()
  }
}

try {
  const missingId = randomUUID()
  let missingError: unknown
  try {
    await openWorker(missingId)
  } catch (error) {
    missingError = error
  }
  assert(
    missingError && typeof missingError === 'object',
    'missing Codex resume unexpectedly started',
  )
  assert(
    'reason' in missingError && missingError.reason === 'not_found',
    `real-not-found-classification failed: ${String(missingError)}`,
  )

  const workerToken = `CODEX-WORKER-${randomUUID().slice(0, 8).toUpperCase()}`
  const workerCreated = await openWorker()
  await runWorkerTurn(
    workerCreated,
    `For this test, the project codename is ${workerToken}. Reply with the project codename only.`,
    workerToken,
  )
  assert(
    workerStoreHasContentType(
      workerCreated.daemonSessionId,
      workerCreated.messageStorePath,
      'stderr',
    ),
    'Codex Worker did not persist real app-server stderr emitted during startup',
  )
  await closeWorker(workerCreated.daemonSessionId)
  await withLocalClient(async (client) => {
    const resumed = await client.thread.resume(
      buildThreadResumeParams({
        threadId: workerCreated.runtimeSessionId,
        workdir,
        model: parseCodexConfig(providerEnv).model,
      }),
    )
    assert.equal(
      resumed.thread.id,
      workerCreated.runtimeSessionId,
      'worker-to-local resume mismatch',
    )
    await runLocalTurn(
      client,
      workerCreated.runtimeSessionId,
      'What project codename was stated earlier in this conversation? Reply with it only.',
      workerToken,
    )
  })
  const restartedWorker = await openWorker(workerCreated.runtimeSessionId)
  await runWorkerTurn(
    restartedWorker,
    'After the daemon-side session restarted, what project codename was stated earlier? Reply with it only.',
    workerToken,
  )
  await closeWorker(restartedWorker.daemonSessionId)

  const localToken = `CODEX-LOCAL-${randomUUID().slice(0, 8).toUpperCase()}`
  const localCreated = await withLocalClient(async (client) => {
    const config = parseCodexConfig(providerEnv)
    const created = await client.thread.start(
      buildThreadStartParams({ workdir, model: config.model }),
    )
    await runLocalTurn(
      client,
      created.thread.id,
      `For this test, the project codename is ${localToken}. Reply with the project codename only.`,
      localToken,
    )
    return created.thread.id
  })
  const workerResumed = await openWorker(localCreated)
  assert.equal(workerResumed.runtimeSessionId, localCreated, 'local-to-worker resume mismatch')
  await runWorkerTurn(
    workerResumed,
    'What project codename was stated earlier in this conversation? Reply with it only.',
    localToken,
  )
  await closeWorker(workerResumed.daemonSessionId)

  console.log(
    JSON.stringify({
      ok: true,
      scenarios: [
        'real-not-found-classification',
        'worker-to-local',
        'worker-to-worker-restart',
        'local-to-worker',
      ],
      workerProcessTree: workerCreated.commands,
      runtimeSessionIds: [workerCreated.runtimeSessionId, localCreated],
      contextMarkers: [workerToken, localToken],
    }),
  )
} finally {
  for (const sessionId of activeWorkerSessionIds) {
    await closeWorker(sessionId).catch(() => undefined)
  }
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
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

function storedWorkerAssistantContains(
  sessionId: string,
  storePath: string,
  text: string,
): boolean {
  if (!existsSync(storePath)) return false
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).some((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'thread_item') return false
      const content = message.content as {
        method?: unknown
        params?: { item?: { type?: unknown } }
      }
      return (
        content?.method === 'item/completed' &&
        content.params?.item?.type === 'agentMessage' &&
        JSON.stringify(content.params.item).includes(text)
      )
    })
  } finally {
    reader.close()
  }
}

function readWorkerMessages(sessionId: string, storePath: string): string {
  if (!existsSync(storePath)) return 'message store not created'
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return JSON.stringify(reader.listAfter(0, reader.maxSeq()))
  } finally {
    reader.close()
  }
}

function countWorkerTurnEnded(sessionId: string, storePath: string): number {
  if (!existsSync(storePath)) return 0
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'control_fact') return false
      const content = message.content as { type?: unknown }
      return content?.type === 'TurnEnded'
    }).length
  } finally {
    reader.close()
  }
}

function workerStoreHasContentType(
  sessionId: string,
  storePath: string,
  contentType: string,
): boolean {
  if (!existsSync(storePath)) return false
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader
      .listAfter(0, reader.maxSeq())
      .some((message) => message.kind === 'raw' && message.contentType === contentType)
  } finally {
    reader.close()
  }
}

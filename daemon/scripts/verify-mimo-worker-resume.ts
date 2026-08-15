/** Real MiMo V1 compatibility verification: local-to-worker and worker-to-local resume. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const tempRoot = mkdtempSync(join(tmpdir(), 'mimo-worker-resume-'))
process.env.BEECODEAI_DIR = tempRoot
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const providerEnv: Record<string, string> = {
  OPENCODE_PROVIDER_ID: 'mimo-resume-verifier',
  OPENAI_API_KEY: 'mimo-resume-verifier-no-model-call',
  OPENAI_BASE_URL: 'http://127.0.0.1:9/v1',
  OPENAI_MODEL: 'mimo-v2.5-pro',
}

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionRegistry },
  { buildOpencodeProviderFromEnv, createPerSessionServer },
  { createOpencodeClient },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/registry'),
  import('../src/services/opencode-server'),
  import('@opencode-ai/sdk'),
])

const provider = buildOpencodeProviderFromEnv(providerEnv.OPENCODE_PROVIDER_ID, providerEnv)
assert(provider, 'failed to build MiMo verifier provider config')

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
      const config = await runtimeWorkerRegistry.bootstrap(body.sessionId, body.pid!, body.port!)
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
const createdIds: string[] = []
const activeWorkerSessionIds = new Set<string>()

async function openWorker(runtimeSessionId?: string): Promise<{
  daemonSessionId: string
  runtimeSessionId: string
  commands: string[]
}> {
  const daemonSessionId = `mimo-resume-${randomUUID()}`
  const taskId = `mimo-resume-task-${process.pid}`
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
      agentId: 'mimo-resume-verifier',
      workdir,
      context: undefined,
      providerEnv,
      runtimeSessionId,
      runtimeType: 'mimocode',
      onScopeCleanup: (id) => guard.unregisterScope(id),
    })
  } catch (error) {
    registry.discardOpeningSession(daemonSessionId)
    throw error
  }
  registry.openWorkerSession({
    sessionId: daemonSessionId,
    taskId,
    agentId: 'mimo-resume-verifier',
    runtimeType: 'mimocode',
    runtimeSession: worker.handle,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  activeWorkerSessionIds.add(daemonSessionId)

  const cgroupPath = join(cgroupRoot, 'sessions', daemonSessionId)
  assert(existsSync(cgroupPath), `MiMo Worker cgroup missing: ${cgroupPath}`)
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
    commands.some((command) => command.includes('mimo') && command.includes('serve')),
    'mimo serve missing from Worker cgroup',
  )
  return { daemonSessionId, runtimeSessionId: worker.handle.runtimeSessionId, commands }
}

async function closeWorker(sessionId: string): Promise<void> {
  try {
    await registry.close(sessionId)
  } finally {
    activeWorkerSessionIds.delete(sessionId)
  }
}

async function withLocalServer<T>(
  run: (client: ReturnType<typeof createOpencodeClient>) => Promise<T>,
) {
  const server = await createPerSessionServer('mimo', [provider], { cwd: workdir })
  const client = createOpencodeClient({ baseUrl: server.url, directory: workdir })
  try {
    return await run(client)
  } finally {
    await closeLocalServer(server)
  }
}

async function closeLocalServer(server: {
  close(): void
  onExit?(listener: () => void): () => void
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        const remove = server.onExit?.(() => {
          remove?.()
          resolve()
        })
        server.close()
        if (!server.onExit) resolve()
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('local mimo serve close timed out')), 5_000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

try {
  const missingId = `ses_missing_${randomUUID().replaceAll('-', '')}`
  let missingError: unknown
  try {
    await openWorker(missingId)
  } catch (error) {
    missingError = error
  }
  assert(
    missingError && typeof missingError === 'object',
    'missing MiMo resume unexpectedly started',
  )
  assert(
    'reason' in missingError && missingError.reason === 'not_found',
    `real-not-found-classification failed: ${String(missingError)}`,
  )

  const workerCreated = await openWorker()
  createdIds.push(workerCreated.runtimeSessionId)
  await closeWorker(workerCreated.daemonSessionId)
  await withLocalServer(async (client) => {
    const resumed = await client.session.get({
      path: { id: workerCreated.runtimeSessionId },
      throwOnError: true,
    })
    assert.equal(
      resumed.data?.id,
      workerCreated.runtimeSessionId,
      'worker-to-local resume mismatch',
    )
  })

  const localCreated = await withLocalServer(async (client) => {
    const created = await client.session.create({
      body: { title: `MiMo local-to-worker ${randomUUID()}` },
      throwOnError: true,
    })
    assert(created.data?.id, 'local MiMo create returned no session ID')
    return created.data.id
  })
  createdIds.push(localCreated)
  const workerResumed = await openWorker(localCreated)
  assert.equal(workerResumed.runtimeSessionId, localCreated, 'local-to-worker resume mismatch')
  await closeWorker(workerResumed.daemonSessionId)

  console.log(
    JSON.stringify({
      ok: true,
      scenarios: ['real-not-found-classification', 'worker-to-local', 'local-to-worker'],
      workerProcessTree: workerCreated.commands,
      runtimeSessionIds: createdIds,
    }),
  )
} finally {
  for (const sessionId of activeWorkerSessionIds) {
    await closeWorker(sessionId).catch(() => undefined)
  }
  if (createdIds.length > 0) {
    await withLocalServer(async (client) => {
      for (const id of createdIds) {
        await client.session.delete({ path: { id }, throwOnError: true }).catch(() => undefined)
      }
    }).catch(() => undefined)
  }
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

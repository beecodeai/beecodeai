/** Verify the managed Pi Worker persists and resumes a completed turn by runtime session ID. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

const tempRoot = mkdtempSync(join(tmpdir(), 'pi-worker-resume-'))
process.env.BEECODEAI_DIR = tempRoot
process.env.BEECODEAI_DISABLE_RESOURCE_GUARD = '1'
const taskId = 900002
const agentId = 900003
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { piSessionDir },
  { SessionMessageReader },
  { SessionRegistry },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/runtime/pi/config'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: number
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

const guard = new ResourceGuard()
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const token = `BANANA-${randomUUID().slice(0, 8).toUpperCase()}`

try {
  const fresh = await openWorker(900001)
  await promptUntilStored(
    fresh.sessionId,
    fresh.messageStorePath,
    fresh.handle,
    `记住这个精确的词以备后用: ${token}。现在原样复述它。`,
    token,
  )
  const runtimeSessionId = fresh.handle.runtimeSessionId
  await registry.close(fresh.sessionId)

  assert(
    readdirSync(piSessionDir(taskId)).some((name) => name.includes(runtimeSessionId)),
    `Pi session file was not persisted for ${runtimeSessionId}`,
  )

  const resumed = await openWorker(900004, runtimeSessionId)
  assert.equal(resumed.handle.runtimeSessionId, runtimeSessionId)
  await promptUntilStored(
    resumed.sessionId,
    resumed.messageStorePath,
    resumed.handle,
    '我刚才让你记住的词是什么？只回复那个词本身，不要其他文字。',
    token,
  )
  await registry.close(resumed.sessionId)

  console.log(JSON.stringify({ ok: true, runtimeSessionId }))
} finally {
  for (const sessionId of registry.listActiveIds()) {
    await registry.close(sessionId).catch(() => undefined)
  }
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

async function openWorker(sessionId: number, runtimeSessionId?: string) {
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])
  const scope = await guard.createScope(sessionId)
  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      serverUrl: 'http://127.0.0.1:1',
      sessionId,
      taskId,
      agentId,
      workdir,
      context: undefined,
      providerEnv,
      runtimeSessionId,
      onScopeCleanup: (id) => guard.unregisterScope(id),
      runtimeType: 'pi',
    })
    registry.openWorkerSession({
      sessionId,
      taskId,
      agentId,
      runtimeType: 'pi',
      runtimeSession: worker.handle,
      messageStorePath: worker.messageStorePath,
    })
    await worker.activate()
    return { sessionId, handle: worker.handle, messageStorePath: worker.messageStorePath }
  } catch (error) {
    registry.discardOpeningSession(sessionId)
    guard.unregisterScope(sessionId)
    throw error
  }
}

async function promptUntilStored(
  sessionId: number,
  messageStorePath: string,
  handle: Awaited<ReturnType<typeof openWorker>>['handle'],
  prompt: string,
  expectedText: string,
): Promise<void> {
  const result = await handle.prompt({ text: prompt })
  assert.equal(result.disposition, 'started-turn')
  const deadline = Date.now() + 90_000
  let observed = ''
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const messages = reader.listNormalizedAfter(0)
    reader.close()
    observed = messages.map((message) => message.content).join('')
    if (observed.includes(expectedText)) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`Pi output did not contain ${expectedText}: ${observed.slice(0, 500)}`)
}

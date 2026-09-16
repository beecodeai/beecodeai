/**
 * Real Claude compatibility verification:
 * - a missing historical session is classified as not_found, never silently replaced here;
 * - a session created by the legacy daemon-local SDK path resumes in the managed Worker;
 * - a session created by the managed Worker resumes through the legacy daemon-local SDK path.
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

const tempRoot = mkdtempSync(join(tmpdir(), 'claude-worker-resume-'))
process.env.BEECODEAI_DIR = tempRoot
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>

const [
  claudeSdk,
  { ResourceGuard },
  { buildAgentSdkOptions },
  { stripClaudeProviderEnv },
  { InputInbox },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { buildRuntimeEnv },
] = await Promise.all([
  import('@anthropic-ai/claude-agent-sdk'),
  import('../src/resources/resource-guard'),
  import('../src/runtime/claude/options'),
  import('../src/runtime/claude/shared'),
  import('../src/runtime/shared/input-inbox'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/services/runtime-env'),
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

const guard = new ResourceGuard()
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const legacySessionId = randomUUID()
const workerSessionId = randomUUID()
const missingSessionId = randomUUID()
const legacyToken = `LEGACY-${randomUUID().slice(0, 8).toUpperCase()}`
const workerToken = `WORKER-${randomUUID().slice(0, 8).toUpperCase()}`

try {
  await verifyMissingResume(missingSessionId)

  await runLocalTurn(
    legacySessionId,
    false,
    `Remember the exact token ${legacyToken}. Reply with that token only.`,
    legacyToken,
  )
  await runWorkerTurn(
    legacySessionId,
    legacySessionId,
    'What exact token did I ask you to remember? Reply with the token only.',
    legacyToken,
  )

  await runWorkerTurn(
    workerSessionId,
    undefined,
    `Remember the exact token ${workerToken}. Reply with that token only.`,
    workerToken,
  )
  await runLocalTurn(
    workerSessionId,
    true,
    'What exact token did I ask you to remember? Reply with the token only.',
    workerToken,
  )

  console.log(
    JSON.stringify({
      ok: true,
      missingResume: 'not_found',
      localToWorker: true,
      workerToLocal: true,
      legacySessionId,
      workerSessionId,
    }),
  )
} finally {
  for (const sessionId of [missingSessionId, legacySessionId, workerSessionId]) {
    if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
    guard.unregisterScope(sessionId)
  }
  await Promise.all([
    claudeSdk.deleteSession(legacySessionId, { dir: workdir }).catch(() => undefined),
    claudeSdk.deleteSession(workerSessionId, { dir: workdir }).catch(() => undefined),
  ])
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

async function verifyMissingResume(runtimeSessionId: string): Promise<void> {
  registry.registerPlaceholder(runtimeSessionId)
  registry.attachTurnQueue(runtimeSessionId, [])
  const scope = await guard.createScope(runtimeSessionId)
  const error = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId: runtimeSessionId,
    taskId: `claude-missing-${process.pid}`,
    agentId: 'claude-resume-verifier',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId,
    runtimeType: 'claude',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  }).catch((caught) => caught)
  const resumeError = error as { name?: unknown; reason?: unknown }
  assert.equal(
    resumeError.name,
    'RuntimeWorkerResumeInvalidError',
    `missing resume did not stay explicit: ${describeError(error)}`,
  )
  assert.equal(
    resumeError.reason,
    'not_found',
    `unexpected missing resume reason: ${String(resumeError.reason)}`,
  )
  await registry.close(runtimeSessionId)
}

function describeError(error: unknown): string {
  if (error instanceof AggregateError) {
    return `${error.name}: ${error.message}; causes=${error.errors.map(describeError).join(' | ')}`
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

async function runWorkerTurn(
  sessionId: string,
  runtimeSessionId: string | undefined,
  prompt: string,
  expectedText: string,
): Promise<void> {
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])
  const scope = await guard.createScope(sessionId)
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId: `claude-resume-${sessionId}`,
    agentId: 'claude-resume-verifier',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId,
    runtimeType: 'claude',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  assert.equal(worker.handle.runtimeSessionId, runtimeSessionId ?? sessionId)
  registry.openWorkerSession({
    sessionId,
    taskId: `claude-resume-${sessionId}`,
    agentId: 'claude-resume-verifier',
    runtimeType: 'claude',
    runtimeSession: worker.handle,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  await worker.handle.prompt({ inputId: 'evt:verify-claude-resume', text: prompt })
  await waitForStoredText(sessionId, worker.messageStorePath, expectedText, 90_000)
  await registry.close(sessionId)
}

async function runLocalTurn(
  runtimeSessionId: string,
  isResume: boolean,
  prompt: string,
  expectedText: string,
): Promise<void> {
  const runtimeEnv = stripClaudeProviderEnv(
    buildRuntimeEnv({ agentId: 'claude-local-verifier', taskId: 'claude-local-verifier' }),
  )
  const options = await buildAgentSdkOptions(
    workdir,
    isResume,
    undefined,
    { env: providerEnv },
    runtimeSessionId,
    'claude-local-verifier',
    'claude-local-verifier',
    undefined,
    runtimeEnv,
  )
  const inbox = new InputInbox<SDKUserMessage>()
  const query = claudeSdk.query({ prompt: inbox, options })
  try {
    await query.initializationResult()
    await inbox.push({
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
    } as SDKUserMessage)
    const messages: SDKMessage[] = []
    while (true) {
      const next = await (query as Query).next()
      assert(!next.done, 'Claude local query ended before a result')
      messages.push(next.value)
      if ((next.value as { type?: string }).type === 'result') break
    }
    assert(
      JSON.stringify(messages).includes(expectedText),
      `Claude local response did not contain ${expectedText}`,
    )
  } finally {
    inbox.close()
    await query.return(undefined)
  }
}

async function waitForStoredText(
  sessionId: string,
  storePath: string,
  expectedText: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(storePath)) {
      const reader = new SessionMessageReader(sessionId, storePath)
      try {
        const messages = reader.listAfter(0, reader.maxSeq())
        if (JSON.stringify(messages).includes(expectedText)) return
      } finally {
        reader.close()
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`timed out waiting for Claude output containing ${expectedText}`)
}

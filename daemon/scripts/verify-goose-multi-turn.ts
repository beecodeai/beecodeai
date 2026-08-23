/**
 * Goose multi-turn verifier
 *
 * Sends two sequential prompts to the same Goose Worker session and verifies:
 * - Both turns complete (turn-ended in SQLite)
 * - Both user prompts persisted
 * - Session context preserved (model references first turn in second response)
 * - Resources cleaned up after close
 *
 * Usage:
 *   source .env.acceptance
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *   pnpm run verify:goose-multi-turn
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  assert(process.env.ACCEPTANCE_ANTHROPIC_BASE_URL, 'ACCEPTANCE_ANTHROPIC_BASE_URL is required')
  assert(process.env.ACCEPTANCE_ANTHROPIC_MODEL, 'ACCEPTANCE_ANTHROPIC_MODEL is required')
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL = process.env.ACCEPTANCE_ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL
}

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { SessionMessageReader },
  { SessionRegistry },
  { createServer },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('node:http'),
])

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
assert(providerEnv.ANTHROPIC_AUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN required (source .env.acceptance)')

const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-multi-turn-'))
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const uniqueWord = `BANANA-${randomUUID().slice(0, 8)}`

// Callback server for Worker ready/committed
const callbackServer = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      sessionId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    const { runtimeWorkerRegistry } = await import('../src/runtime/worker/runtime-worker-registry')
    if (req.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!)
    } else if (req.url === '/api/daemon/runtimeWorker/bootstrap') {
      const config = await runtimeWorkerRegistry.bootstrap(body.sessionId, body.port!)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(config))
      return
    } else if (req.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
      )
    } else if (req.url === '/api/daemon/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(body.sessionId, body.committedThrough!)
    }
    res.writeHead(200)
    res.end()
  } catch {
    res.writeHead(500)
    res.end()
  }
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = (callbackServer.address() as { port: number }).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard(cgroupRoot)
const sessionId = `multi-turn-${randomUUID().slice(0, 8)}`
const scope = await guard.createScope(sessionId)
const cgroupPath = join(cgroupRoot, 'sessions', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'))

const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])

let primaryError: unknown
let resultJson: string | undefined

try {
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId: `multi-turn-${process.pid}`,
    agentId: 'multi-turn-agent',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId: undefined,
    runtimeType: 'goose',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  const messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    agentId: 'multi-turn-agent',
    taskId: `multi-turn-${process.pid}`,
    runtimeType: 'goose',
    runtimeSession: worker.handle,
    workerInstanceId: worker.workerInstanceId,
    messageStorePath,
  })
  await worker.activate()

  // --- Turn 1: ask model to remember a word ---
  console.log(`[turn-1] prompting with unique word: ${uniqueWord}`)
  const prompt1 = await worker.handle.prompt({
    text: `Remember this word and reply with it: ${uniqueWord}`,
  })
  assert(
    prompt1.disposition === 'started-turn' || prompt1.disposition === 'steered-turn',
    `Turn 1 rejected: ${JSON.stringify(prompt1)}`,
  )

  // Wait for turn-ended in SQLite (up to 60s)
  await waitForTurnEnded(messageStorePath, 60_000)
  console.log('[turn-1] turn-ended detected')

  // --- Turn 2: ask model to recall the word ---
  console.log('[turn-2] prompting for recall')
  const prompt2 = await worker.handle.prompt({
    text: 'What was the word I asked you to remember in my previous message?',
  })
  assert(
    prompt2.disposition === 'started-turn' || prompt2.disposition === 'steered-turn',
    `Turn 2 rejected: ${JSON.stringify(prompt2)}`,
  )

  // Wait for second turn-ended
  await waitForTurnEnded(messageStorePath, 60_000, 2)
  console.log('[turn-2] turn-ended detected')

  // --- Verify SQLite ---
  // Record turn-1 boundary: first turn-ended seq
  const reader1 = new SessionMessageReader(sessionId, messageStorePath)
  const turn1Msgs = reader1.listAfter(0, reader1.maxSeq())
  reader1.close()
  const turn1Endeds = turn1Msgs.filter(
    (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
  )
  const turn1Boundary = turn1Endeds.length > 0 ? turn1Endeds[0].seq : 0

  // Check turn-2 content AFTER turn-1 boundary for uniqueWord
  const reader2 = new SessionMessageReader(sessionId, messageStorePath)
  const turn2Msgs = reader2.listAfter(turn1Boundary, reader2.maxSeq())
  const allMsgs = reader2.listAfter(0, reader2.maxSeq())
  const normalizedTypes = reader2.listNormalizedAfter(0).map((m) => m.contentType)
  reader2.close()

  const turn2Content = turn2Msgs.map((m) => JSON.stringify(m.content)).join(' ')
  const wordRecalledInTurn2 = turn2Content.includes(uniqueWord)

  const userPrompts = normalizedTypes.filter((t) => t === 'user_prompt')
  const turnEndeds = allMsgs.filter(
    (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
  )

  // Assertions
  assert.equal(userPrompts.length, 2, `Expected 2 user_prompts, got ${userPrompts.length}`)
  assert(turnEndeds.length >= 2, `Expected >=2 turn-ended, got ${turnEndeds.length}`)
  assert(
    wordRecalledInTurn2,
    `Turn 2 response does not contain uniqueWord "${uniqueWord}" (context lost)`,
  )

  // Close session
  await registry.close(sessionId)

  // Verify cleanup
  assert(!existsSync(cgroupPath), `cgroup remains: ${cgroupPath}`)
  assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

  resultJson = JSON.stringify({
    ok: true,
    scenario: 'goose-multi-turn',
    sessionId,
    runtimeSessionId: worker.handle.runtimeSessionId,
    maxSeq: allMsgs.length,
    userPromptCount: userPrompts.length,
    turnEndedCount: turnEndeds.length,
    wordRecalledInTurn2,
    uniqueWord,
  })
} catch (err) {
  primaryError = err
  console.error('[multi-turn] FAIL:', err)
} finally {
  guard.unregisterScope(sessionId)
  if (registry.get(sessionId)) {
    try {
      await registry.close(sessionId)
    } catch (e) {
      primaryError = primaryError ?? e
    }
  }
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

if (resultJson && !primaryError) {
  console.log(resultJson)
}
if (primaryError) process.exitCode = 1

// --- Helpers ---

async function waitForTurnEnded(
  messageStorePath: string,
  timeoutMs: number,
  minCount = 1,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const msgs = reader.listAfter(0, reader.maxSeq())
    reader.close()
    const turnEndeds = msgs.filter(
      (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
    )
    if (turnEndeds.length >= minCount) return
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`Timed out waiting for turn-ended (minCount=${minCount})`)
}

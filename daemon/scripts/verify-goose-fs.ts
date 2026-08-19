/**
 * Goose ACP fs handler verifier
 *
 * Tests readTextFile/writeTextFile through Goose's ACP tool:
 *   1. Send prompt asking model to write a unique word to a file
 *   2. Wait for turn-ended, verify file was written
 *   3. Send second prompt asking model to read the file
 *   4. Verify model reports the correct content
 *
 * Usage:
 *   source .env.acceptance
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *   pnpm run verify:goose-fs
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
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
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

const filteredEnv: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) {
  if (
    v !== undefined &&
    (k.startsWith('OPENAI_') || k.startsWith('ANTHROPIC_') || k.startsWith('DEEPSEEK_'))
  ) {
    filteredEnv[k] = v
  }
}
assert(filteredEnv.ANTHROPIC_AUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN required')

const uniqueWord = `ORCHID-${randomUUID().slice(0, 8)}`
const testFileName = `test-${randomUUID().slice(0, 8)}.txt`
// Set up ACP handler log for capturing readTextFile/writeTextFile invocations
const acpHandlerLogPath = join(
  process.cwd(),
  'tmp',
  `goose-fs-acp-log-${randomUUID().slice(0, 8)}.jsonl`,
)
process.env.BEECODEAI_INTERNAL_TEST_MODE = '1'
process.env.BEECODEAI_ACP_HANDLER_LOG = acpHandlerLogPath

const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-fs-'))
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

let primaryError: unknown
let resultJson: string | undefined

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
const sessionId = `fs-${randomUUID().slice(0, 8)}`
const scope = await guard.createScope(sessionId)
const cgroupPath = join(cgroupRoot, 'sessions', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'))

const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])

try {
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId: `fs-${process.pid}`,
    agentId: 'fs-agent',
    workdir,
    context: undefined,
    providerEnv: filteredEnv,
    runtimeSessionId: undefined,
    runtimeType: 'goose',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  const messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    agentId: 'fs-agent',
    taskId: `fs-${process.pid}`,
    runtimeType: 'goose',
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()

  // --- Turn 1: ask model to write a file ---
  console.log(`[turn-1] asking model to write "${uniqueWord}" to ${testFileName}`)
  const prompt1 = await worker.handle.prompt({
    text: `Write the exact text "${uniqueWord}" to the file "${testFileName}" in the current directory, then confirm you wrote it.`,
  })
  assert(
    prompt1.disposition === 'started-turn' || prompt1.disposition === 'steered-turn',
    `Turn 1 rejected: ${JSON.stringify(prompt1)}`,
  )

  await waitForTurnEnded(messageStorePath, 60_000)
  console.log('[turn-1] turn-ended detected')

  // Check if file was written
  const filePath = join(workdir, testFileName)
  const fileExists = existsSync(filePath)
  let fileContent = ''
  if (fileExists) {
    fileContent = readFileSync(filePath, 'utf8').trim()
  }
  console.log(`[turn-1] file exists: ${fileExists}, content: "${fileContent.slice(0, 100)}"`)

  // --- Turn 2: ask model to read the file ---
  console.log(`[turn-2] asking model to read ${testFileName}`)
  const prompt2 = await worker.handle.prompt({
    text: `Read the file "${testFileName}" and tell me its exact content.`,
  })
  assert(
    prompt2.disposition === 'started-turn' || prompt2.disposition === 'steered-turn',
    `Turn 2 rejected: ${JSON.stringify(prompt2)}`,
  )

  await waitForTurnEnded(messageStorePath, 60_000, 2)
  console.log('[turn-2] turn-ended detected')

  // Verify SQLite
  const reader = new SessionMessageReader(sessionId, messageStorePath)
  const maxSeq = reader.maxSeq()
  const msgs = reader.listAfter(0, maxSeq)
  const normalizedTypes = reader.listNormalizedAfter(0).map((m) => m.contentType)
  reader.close()

  const userPrompts = normalizedTypes.filter((t) => t === 'user_prompt')
  const turnEndeds = msgs.filter(
    (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
  )

  // Check if turn-2 response contains the uniqueWord
  const turn1Endeds = msgs.filter(
    (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
  )
  const turn1Boundary = turn1Endeds.length > 0 ? turn1Endeds[0].seq : 0
  const turn2Msgs = msgs.filter((m) => m.seq > turn1Boundary)
  const turn2Content = turn2Msgs.map((m) => JSON.stringify(m.content)).join(' ')
  const wordInTurn2 = turn2Content.includes(uniqueWord)

  assert(
    wordInTurn2,
    `Model did not recall uniqueWord "${uniqueWord}" in turn-2 (fs read not proven)`,
  )

  // Verify ACP readTextFile/writeTextFile handler invocations
  let writeTextFileInvoked = false
  let readTextFileInvoked = false
  if (existsSync(acpHandlerLogPath)) {
    const logContent = readFileSync(acpHandlerLogPath, 'utf8')
    for (const line of logContent.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry.handler === 'writeTextFile') writeTextFileInvoked = true
        if (entry.handler === 'readTextFile') readTextFileInvoked = true
      } catch {
        /* skip malformed lines */
      }
    }
  }
  assert(writeTextFileInvoked, 'ACP writeTextFile handler was not invoked')
  assert(readTextFileInvoked, 'ACP readTextFile handler was not invoked')
  console.log(
    `[fs] ACP handlers: writeTextFile=${writeTextFileInvoked}, readTextFile=${readTextFileInvoked}`,
  )

  // Assert
  assert(fileExists, `File ${testFileName} was not written by model`)
  assert(
    fileContent.includes(uniqueWord),
    `File content does not contain uniqueWord: "${fileContent.slice(0, 100)}"`,
  )
  assert.equal(userPrompts.length, 2, `Expected 2 user_prompts, got ${userPrompts.length}`)
  assert(turnEndeds.length >= 2, `Expected >=2 turn-ended, got ${turnEndeds.length}`)

  // Close
  await registry.close(sessionId)
  assert(!existsSync(cgroupPath), `cgroup remains: ${cgroupPath}`)
  assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

  resultJson = JSON.stringify({
    ok: true,
    scenario: 'goose-fs',
    sessionId,
    runtimeSessionId: worker.handle.runtimeSessionId,
    maxSeq,
    userPromptCount: userPrompts.length,
    turnEndedCount: turnEndeds.length,
    fileWritten: fileExists,
    fileContentMatch: fileContent.includes(uniqueWord),
    wordRecalledInTurn2: wordInTurn2,
    testFileName,
    uniqueWord,
  })
} catch (err) {
  primaryError = err
  console.error('[fs] FAIL:', err)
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
  try {
    rmSync(acpHandlerLogPath, { force: true })
  } catch {
    /* */
  }
}

if (resultJson && !primaryError) {
  console.log(resultJson)
}
if (primaryError) process.exitCode = 1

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

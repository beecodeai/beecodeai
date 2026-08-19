/**
 * Goose restart resume verifier
 *
 * Tests ACP session/load across Worker lifecycle (not Daemon process restart):
 *   1. Create Goose session, send prompt with unique word, wait for turn-ended, close
 *   2. Create NEW Worker with same runtimeSessionId (resume), ask to recall the word
 *   3. Verify model recalls the word → proves ACP session/load restored context
 *
 * Usage:
 *   source .env.acceptance
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *   pnpm run verify:goose-resume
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
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])
const { createServer } = await import('node:http')

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
assert(providerEnv.ANTHROPIC_AUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN required')

const uniqueWord = `CHERRY-${randomUUID().slice(0, 8)}`
let primaryError: unknown
let resultJson: string | undefined
let runtimeSessionId: string | undefined

// --- Phase 1: create session, send prompt, close ---
console.log(`[phase-1] creating session with unique word: ${uniqueWord}`)
{
  const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-resume-1-'))
  const workdir = join(tempRoot, 'workdir')
  mkdirSync(workdir, { recursive: true })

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
      const { runtimeWorkerRegistry } = await import(
        '../src/runtime/worker/runtime-worker-registry'
      )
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
  const sessionId = `resume-1-${randomUUID().slice(0, 8)}`
  const scope = await guard.createScope(sessionId)

  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId: `resume-1-${process.pid}`,
      agentId: 'resume-agent',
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
      agentId: 'resume-agent',
      taskId: `resume-1-${process.pid}`,
      runtimeType: 'goose',
      runtimeSession: worker.handle,
      messageStorePath,
    })
    await worker.activate()

    runtimeSessionId = worker.handle.runtimeSessionId
    console.log(`[phase-1] runtimeSessionId: ${runtimeSessionId}`)

    const prompt = await worker.handle.prompt({
      text: `Remember this word and reply with it: ${uniqueWord}`,
    })
    assert(
      prompt.disposition === 'started-turn' || prompt.disposition === 'steered-turn',
      `Prompt rejected: ${JSON.stringify(prompt)}`,
    )

    // Wait for turn-ended
    await waitForTurnEnded(sessionId, messageStorePath, 60_000)
    console.log('[phase-1] turn-ended detected')

    // Close session and verify cleanup
    await registry.close(sessionId)
    console.log('[phase-1] session closed')

    const cp1 = cgroupPath(sessionId, cgroupRoot)
    assert(!existsSync(cp1), `Phase-1 cgroup remains: ${cp1}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Phase-1 writer lease remains')

    // Verify SQLite has the prompt
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const types = reader.listNormalizedAfter(0).map((m) => m.contentType)
    reader.close()
    assert(types.includes('user_prompt'), 'Phase-1 missing user_prompt')
  } catch (err) {
    primaryError = err
    console.error('[phase-1] FAIL:', err)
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
}

// --- Phase 2: resume with same runtimeSessionId ---
if (!primaryError && runtimeSessionId) {
  console.log(`[phase-2] resuming with runtimeSessionId: ${runtimeSessionId}`)
  const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-resume-2-'))
  const workdir = join(tempRoot, 'workdir')
  mkdirSync(workdir, { recursive: true })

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
      const { runtimeWorkerRegistry } = await import(
        '../src/runtime/worker/runtime-worker-registry'
      )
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
  const sessionId = `resume-2-${randomUUID().slice(0, 8)}`
  const scope = await guard.createScope(sessionId)

  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId: `resume-2-${process.pid}`,
      agentId: 'resume-agent',
      workdir,
      context: undefined,
      providerEnv,
      runtimeSessionId, // Resume with the same Goose session ID
      runtimeType: 'goose',
      onScopeCleanup: (id) => guard.unregisterScope(id),
    })
    const messageStorePath = worker.messageStorePath
    registry.openWorkerSession({
      sessionId,
      agentId: 'resume-agent',
      taskId: `resume-2-${process.pid}`,
      runtimeType: 'goose',
      runtimeSession: worker.handle,
      messageStorePath,
    })
    await worker.activate()

    console.log(`[phase-2] resumed, runtimeSessionId: ${worker.handle.runtimeSessionId}`)

    const prompt = await worker.handle.prompt({
      text: 'What was the word I asked you to remember?',
    })
    assert(
      prompt.disposition === 'started-turn' || prompt.disposition === 'steered-turn',
      `Resume prompt rejected: ${JSON.stringify(prompt)}`,
    )

    // Wait for turn-ended
    await waitForTurnEnded(sessionId, messageStorePath, 60_000)
    console.log('[phase-2] turn-ended detected')

    // Verify SQLite
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeq = reader.maxSeq()
    const msgs = reader.listAfter(0, maxSeq)
    reader.close()

    // Check if the unique word appears in the model's response
    const allContent = msgs
      .filter((m) => m.kind === 'normalized' || m.kind === 'raw')
      .map((m) => JSON.stringify(m.content))
      .join(' ')
    const wordRecalled = allContent.includes(uniqueWord)

    assert(wordRecalled, `Model did not recall uniqueWord "${uniqueWord}" in phase-2`)
    assert.equal(
      worker.handle.runtimeSessionId,
      runtimeSessionId,
      'runtimeSessionId mismatch after resume',
    )

    // Close session
    await registry.close(sessionId)

    const cp = cgroupPath(sessionId, cgroupRoot)
    assert(!existsSync(cp), `cgroup remains: ${cp}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

    resultJson = JSON.stringify({
      ok: true,
      scenario: 'goose-resume',
      runtimeSessionId,
      resumedSessionId: worker.handle.runtimeSessionId,
      maxSeq,
      wordRecalled,
      uniqueWord,
    })
  } catch (err) {
    primaryError = err
    console.error('[phase-2] FAIL:', err)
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
}

if (resultJson && !primaryError) {
  console.log(resultJson)
}
if (primaryError) process.exitCode = 1

function cgroupPath(sessionId: string, root: string): string {
  return join(root, 'sessions', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'))
}

async function waitForTurnEnded(
  sid: string,
  messageStorePath: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(sid, messageStorePath)
    const msgs = reader.listAfter(0, reader.maxSeq())
    reader.close()
    const turnEndeds = msgs.filter(
      (m) => m.kind === 'raw' && JSON.stringify(m.content).includes('turn-ended'),
    )
    if (turnEndeds.length > 0) return
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('Timed out waiting for turn-ended')
}

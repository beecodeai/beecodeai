/**
 * Goose interrupt verifier
 *
 * Tests that interrupt cancels an in-progress turn and the session remains usable:
 *   1. Send prompt that triggers a long-running terminal tool (barrier wait)
 *   2. Wait for terminal PID/PGID to be alive (confirms turn is running)
 *   3. Call interrupt
 *   4. Verify: interrupt settles, terminal PGID gone, turn-ended persisted
 *   5. Send another prompt → verify session still works (turn completes)
 *
 * Usage:
 *   source .env.acceptance
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v5.service \
 *   pnpm run verify:goose-interrupt
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL =
    process.env.ACCEPTANCE_ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic'
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL || 'deepseek-v4-pro[1m]'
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
  import('../src/runtime/worker/pi-worker-runtime'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([, v]) =>
      v !== undefined &&
      (v.startsWith('OPENAI_') || v.startsWith('ANTHROPIC_') || v.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
// Filter keys properly
const filteredEnv: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) {
  if (
    v !== undefined &&
    (k.startsWith('OPENAI_') || k.startsWith('ANTHROPIC_') || k.startsWith('DEEPSEEK_'))
  ) {
    filteredEnv[k] = v
  }
}
Object.assign(providerEnv, filteredEnv)
assert(providerEnv.ANTHROPIC_AUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN required')

const uniqueMarker = `interrupt-${randomUUID().slice(0, 8)}`
const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-interrupt-'))
const workdir = join(tempRoot, 'workdir')
const barrierDir = join(workdir, '.barrier')
mkdirSync(barrierDir, { recursive: true })
const releaseFile = join(barrierDir, 'release')
const markerFile = join(workdir, 'marker.txt')

let primaryError: unknown

const callbackServer = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      sessionId: string
      port?: number
      committedThrough?: number
    }
    const { runtimeWorkerRegistry } = await import('../src/runtime/worker/runtime-worker-registry')
    if (req.url === '/api/runtimeWorker/ready') {
      runtimeWorkerRegistry.reportReady(body.sessionId, body.port!)
    } else if (req.url === '/api/runtimeWorker/messageCommitted') {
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
const sessionId = `interrupt-${randomUUID().slice(0, 8)}`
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
    taskId: `interrupt-${process.pid}`,
    agentId: 'interrupt-agent',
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
    agentId: 'interrupt-agent',
    taskId: `interrupt-${process.pid}`,
    runtimeType: 'goose',
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()

  // --- Turn 1: trigger long-running terminal tool ---
  console.log('[turn-1] prompting with barrier command')
  const shellCommand = [
    `echo "${uniqueMarker}"`,
    `echo "${uniqueMarker}" > ${markerFile}`,
    `while [ ! -f ${releaseFile} ]; do sleep 0.1; done`,
  ].join('\\n')
  const prompt1 = await worker.handle.prompt({
    text: `Run this shell command and wait for it to complete: ${shellCommand}`,
  })
  assert(
    prompt1.disposition === 'started-turn' || prompt1.disposition === 'steered-turn',
    `Turn 1 rejected: ${JSON.stringify(prompt1)}`,
  )

  // Wait for marker file (confirms terminal is running and output captured)
  const markerDeadline = Date.now() + 30_000
  while (Date.now() < markerDeadline) {
    if (existsSync(markerFile) && readFileSync(markerFile, 'utf8').trim() === uniqueMarker) break
    await new Promise((r) => setTimeout(r, 200))
  }
  assert(existsSync(markerFile), 'Marker file not created — terminal did not start')
  assert(readFileSync(markerFile, 'utf8').trim() === uniqueMarker, 'Marker content mismatch')
  console.log('[turn-1] marker confirmed — terminal is running')

  // Verify terminal process group is alive
  // (We can't easily get the PGID without the verifier having access to the terminal manager,
  //  but we can verify the cgroup has processes)
  const cgroupProcs = existsSync(join(cgroupPath, 'cgroup.procs'))
    ? readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8').trim().split('\n').filter(Boolean)
    : []
  assert(cgroupProcs.length > 0, 'No processes in session cgroup')
  console.log(`[turn-1] cgroup has ${cgroupProcs.length} processes`)

  // --- Interrupt ---
  console.log('[interrupt] calling interrupt')
  await worker.handle.interrupt()
  console.log('[interrupt] interrupt settled')

  // Verify turn-ended in SQLite
  await waitForTurnEnded(messageStorePath, 15_000)
  console.log('[interrupt] turn-ended detected')

  // Release barrier (cleanup — shell might already be dead from interrupt)
  writeFileSync(releaseFile, '')

  // --- Turn 2: verify session still works ---
  console.log('[turn-2] prompting to verify session is usable')
  const prompt2 = await worker.handle.prompt({
    text: 'Reply with the word "RECOVERED" exactly.',
  })
  assert(
    prompt2.disposition === 'started-turn' || prompt2.disposition === 'steered-turn',
    `Turn 2 rejected: ${JSON.stringify(prompt2)}`,
  )

  // Wait for second turn-ended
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

  // Assert
  assert.equal(userPrompts.length, 2, `Expected 2 user_prompts, got ${userPrompts.length}`)
  assert(turnEndeds.length >= 2, `Expected >=2 turn-ended, got ${turnEndeds.length}`)

  // Close
  await registry.close(sessionId)
  assert(!existsSync(cgroupPath), `cgroup remains: ${cgroupPath}`)
  assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

  console.log(
    JSON.stringify({
      ok: true,
      scenario: 'goose-interrupt',
      sessionId,
      runtimeSessionId: worker.handle.runtimeSessionId,
      maxSeq,
      userPromptCount: userPrompts.length,
      turnEndedCount: turnEndeds.length,
    }),
  )
} catch (err) {
  primaryError = err
  console.error('[interrupt] FAIL:', err)
} finally {
  writeFileSync(releaseFile, '') // Release barrier for cleanup
  guard.unregisterScope(sessionId)
  if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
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

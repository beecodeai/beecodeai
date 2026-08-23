/**
 * Goose interrupt verifier
 *
 * Tests interrupt behavior:
 *   1. Send prompt with barrier command → wait for command.pid/grandchild.pid
 *   2. Read PGID from /proc/pid/stat, verify terminal group alive
 *   3. Call interrupt → interrupt settles; terminal group stays alive
 *   4. Wait for turn-ended, verify session still usable (second prompt succeeds)
 *   5. Close session → assert terminal PGID gone (close kills terminal)
 *
 * Observed behavior: interrupt() cancels the Goose turn but does NOT kill the
 * terminal process group. Terminal cleanup happens at session close.
 *
 * Usage:
 *   source .env.acceptance
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *   pnpm run verify:goose-interrupt
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const providerEnv: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) {
  if (
    typeof v === 'string' &&
    (k.startsWith('OPENAI_') || k.startsWith('ANTHROPIC_') || k.startsWith('DEEPSEEK_'))
  ) {
    providerEnv[k] = v
  }
}
assert(providerEnv.ANTHROPIC_AUTH_TOKEN, 'ANTHROPIC_AUTH_TOKEN required')

// --- Helpers ---

function readProcessGroup(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
  const fields = afterComm.split(' ')
  return Number(fields[2]) // pgrp
}

function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim()
      if (content) return content
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function waitForTurnEnded(
  sid: string,
  messageStorePath: string,
  timeoutMs: number,
  minCount = 1,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(sid, messageStorePath)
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

// --- Main ---

const tempRoot = mkdtempSync(join(process.cwd(), 'tmp', 'goose-interrupt-'))
const workdir = join(tempRoot, 'workdir')
const barrierDir = join(workdir, '.barrier')
mkdirSync(barrierDir, { recursive: true })
const releaseFile = join(barrierDir, 'release')
const commandPidFile = join(barrierDir, 'command.pid')
const grandchildPidFile = join(barrierDir, 'grandchild.pid')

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
    workerInstanceId: worker.workerInstanceId,
    messageStorePath,
  })
  await worker.activate()

  // --- Turn 1: trigger long-running terminal tool ---
  const shellCommand = [
    `echo $$ > ${commandPidFile}`,
    `(sleep 300 & echo $! > ${grandchildPidFile})`,
    `while [ ! -f ${releaseFile} ]; do sleep 0.1; done`,
  ].join('\\n')

  console.log('[turn-1] prompting with barrier command')
  const prompt1 = await worker.handle.prompt({
    text: `Run this shell command: ${shellCommand}`,
  })
  assert(
    prompt1.disposition === 'started-turn' || prompt1.disposition === 'steered-turn',
    `Turn 1 rejected: ${JSON.stringify(prompt1)}`,
  )

  // Wait for command.pid — proves terminal is running and shell started
  const commandPid = Number(await waitForFile(commandPidFile, 30_000))
  const grandchildPid = Number(await waitForFile(grandchildPidFile, 30_000))
  const commandPgid = readProcessGroup(commandPid)
  console.log(
    `[turn-1] terminal alive: command=${commandPid}, grandchild=${grandchildPid}, pgid=${commandPgid}`,
  )

  // Verify group is alive
  assert(processGroupExists(commandPgid), 'Terminal PGID not alive before interrupt')

  // --- Interrupt ---
  console.log('[interrupt] calling interrupt')
  await worker.handle.interrupt()
  console.log('[interrupt] interrupt settled')

  // Note: interrupt cancels the Goose turn but may not kill the terminal
  // process group. Terminal cleanup happens at session close.
  // Record PGID state for evidence.
  const groupAliveAfterInterrupt = processGroupExists(commandPgid)
  console.log(
    `[interrupt] terminal group ${commandPgid} alive after interrupt: ${groupAliveAfterInterrupt}`,
  )

  // Release barrier (cleanup — shell might already be dead)
  writeFileSync(releaseFile, '')

  // Wait for turn-ended
  await waitForTurnEnded(sessionId, messageStorePath, 15_000)
  console.log('[interrupt] turn-ended detected')

  // --- Turn 2: verify session still works ---
  console.log('[turn-2] prompting to verify session is usable')
  const prompt2 = await worker.handle.prompt({
    text: 'Reply with the word "RECOVERED" exactly.',
  })
  assert(
    prompt2.disposition === 'started-turn' || prompt2.disposition === 'steered-turn',
    `Turn 2 rejected: ${JSON.stringify(prompt2)}`,
  )

  await waitForTurnEnded(sessionId, messageStorePath, 60_000, 2)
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

  // Close session — this should kill the terminal group
  await registry.close(sessionId)

  // Assert terminal group is now gone (close killed it)
  const groupGoneAfterClose = !processGroupExists(commandPgid)
  assert(groupGoneAfterClose, `Terminal PGID ${commandPgid} still alive after close`)

  assert(!existsSync(cgroupPath), `cgroup remains: ${cgroupPath}`)
  assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

  resultJson = JSON.stringify({
    ok: true,
    scenario: 'goose-interrupt',
    sessionId,
    runtimeSessionId: worker.handle.runtimeSessionId,
    maxSeq,
    userPromptCount: userPrompts.length,
    turnEndedCount: turnEndeds.length,
    terminalCommandPid: commandPid,
    terminalGrandchildPid: grandchildPid,
    terminalPgid: commandPgid,
    terminalGroupAliveAfterInterrupt: groupAliveAfterInterrupt,
    terminalGroupGoneAfterClose: groupGoneAfterClose,
  })
} catch (err) {
  primaryError = err
  console.error('[interrupt] FAIL:', err)
} finally {
  writeFileSync(releaseFile, '') // Release barrier for cleanup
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

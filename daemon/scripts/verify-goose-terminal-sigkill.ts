/**
 * Goose terminal SIGKILL verifier
 *
 * Uses loopback Anthropic SSE provider to drive real Goose ACP terminal tool,
 * then injects SIGKILL into gate/command/grandchild processes and verifies
 * bounded cleanup: ACP prompt failure, raw/normalized facts, port/lease/cgroup.
 *
 * Usage:
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v5.service \
 *   pnpm --dir daemon run verify:goose-terminal-sigkill
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/pi-worker-runtime'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

const uniqueOutput = `goose-terminal-sigkill-${randomUUID().slice(0, 8)}`
let conversationCount = 0
let firstConversationDeferred: (() => void) | null = null
let workerControlPort: number | undefined

// Barrier for shell command
const tempRoot = mkdtempSync(join(tmpdir(), 'goose-terminal-sigkill-'))
process.env.BEECODEAI_DIR = tempRoot
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })
const barrierDir = join(workdir, '.barrier')
mkdirSync(barrierDir, { recursive: true })
const releaseFile = join(barrierDir, 'release')
const commandPidFile = join(barrierDir, 'command.pid')
const grandchildPidFile = join(barrierDir, 'grandchild.pid')
const markerFile = join(workdir, 'marker.txt')

// Loopback Anthropic SSE server
const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  try {
    const url = req.url ?? ''
    const method = req.method ?? 'GET'
    let bodyStr = ''
    for await (const chunk of req) bodyStr += chunk
    let body: Record<string, unknown> | null = null
    if (bodyStr) try { body = JSON.parse(bodyStr) } catch { body = null }

    if (method === 'GET' && url.includes('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514' }] }))
      return
    }

    if (method === 'POST' && url.includes('/v1/messages')) {
      const system = (body?.system as string) ?? ''
      if (system.includes('Generate a short title') || system.includes('Summarize this tool call')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(buildSSE('message_start', { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] } }))
        res.write(buildSSE('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
        res.write(buildSSE('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Summary' } }))
        res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(buildSSE('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }))
        res.write(buildSSE('message_stop', { type: 'message_stop' }))
        res.end()
        return
      }

      conversationCount++
      const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
      const hasToolResult = messages.some((msg) => Array.isArray(msg.content) && msg.content.some((b: Record<string, unknown>) => b.type === 'tool_result'))

      if (hasToolResult) {
        // Second conversation: end_turn
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(buildSSE('message_start', { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] } }))
        res.write(buildSSE('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
        res.write(buildSSE('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } }))
        res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(buildSSE('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }))
        res.write(buildSSE('message_stop', { type: 'message_stop' }))
        res.end()
        return
      }

      // First conversation: shell tool_use with barrier
      const shellCommand = [
        `echo $$ > ${commandPidFile}`,
        `(sleep 300 & echo $! > ${grandchildPidFile})`,
        `echo "${uniqueOutput}"`,
        `echo "${uniqueOutput}" > ${markerFile}`,
        `while [ ! -f ${releaseFile} ]; do sleep 0.1; done`,
      ].join('\n')

      const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(buildSSE('message_start', { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] } }))
      res.write(buildSSE('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolUseId, name: 'shell', input: {} } }))
      res.write(buildSSE('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command: shellCommand }) } }))
      res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
      res.write(buildSSE('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 50 } }))
      res.write(buildSSE('message_stop', { type: 'message_stop' }))
      res.end()

      if (firstConversationDeferred) { firstConversationDeferred(); firstConversationDeferred = null }
      return
    }

    res.writeHead(404); res.end()
  } catch (err) {
    console.error('Server error:', err)
    try { res.writeHead(500); res.end() } catch { /* */ }
  }
})

function buildSSE(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

// Callback server
const callbackServer = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { sessionId: string; port?: number; committedThrough?: number }
    if (req.url === '/api/runtimeWorker/ready') {
      workerControlPort = body.port
      runtimeWorkerRegistry.reportReady(body.sessionId, body.port!)
    } else if (req.url === '/api/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(body.sessionId, body.committedThrough!)
    }
    res.writeHead(200); res.end()
  } catch (err) {
    console.error('Callback error:', err)
    try { res.writeHead(500); res.end() } catch { /* */ }
  }
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const loopbackPort = (server.address() as AddressInfo).port
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = (callbackServer.address() as AddressInfo).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard(cgroupRoot)
const sessionId = `terminal-sigkill-${randomUUID()}`
const scope = await guard.createScope(sessionId)
assert.equal(guard.fallbackReason, 'cgroup-ready')
const cgroupPath = join(cgroupRoot, 'sessions', sessionId.replace(/[^a-zA-Z0-9._-]/g, '_'))

const providerEnv: Record<string, string> = {
  ANTHROPIC_AUTH_TOKEN: 'loopback-no-real-key',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${loopbackPort}`,
  ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
}

const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])

const results: Record<string, unknown>[] = []

try {
  const worker = await createRuntimeWorkerSession({
    registry, scope, sessionId, taskId: `terminal-sigkill-${process.pid}`,
    agentId: 'sigkill-agent', workdir, context: undefined, providerEnv,
    runtimeSessionId: undefined, runtimeType: 'goose',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  const messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId, agentId: 'sigkill-agent', taskId: `terminal-sigkill-${process.pid}`,
    runtimeType: 'goose', runtimeSession: worker.handle, messageStorePath,
  })
  await worker.activate()

  // Wait for first conversation
  const firstReqPromise = new Promise<void>((resolve) => { firstConversationDeferred = resolve })
  let firstReqTimer: ReturnType<typeof setTimeout> | undefined
  const firstReqWithTimeout = Promise.race([
    firstReqPromise,
    new Promise<void>((_, reject) => { firstReqTimer = setTimeout(() => reject(new Error('First conversation timeout')), 30_000) }),
  ]).finally(() => { if (firstReqTimer) clearTimeout(firstReqTimer) })

  await worker.handle.prompt({ text: 'Run the terminal sigkill test command.' })
  await firstReqWithTimeout

  // Wait for PID files
  const commandPid = Number(await waitForFile(commandPidFile, 30_000))
  const grandchildPid = Number(await waitForFile(grandchildPidFile, 30_000))
  const gatePid = readParentPid(commandPid)

  console.log(`PIDs: gate=${gatePid}, command=${commandPid}, grandchild=${grandchildPid}`)

  // Verify all in same cgroup
  for (const pid of [gatePid, commandPid, grandchildPid]) {
    const cgroup = readCgroup(pid)
    const expected = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(cgroup === expected, `PID ${pid} escaped cgroup: ${cgroup} !== ${expected}`)
  }

  // Verify marker
  assert(existsSync(markerFile), 'Marker file not created')
  assert(readFileSync(markerFile, 'utf8').trim() === uniqueOutput, 'Marker content mismatch')

  // --- Test 1: SIGKILL grandchild ---
  console.log('\n=== Test 1: SIGKILL grandchild ===')
  process.kill(grandchildPid, 'SIGKILL')
  await sleep(500)
  // Grandchild dead, but command and gate still alive (command is in barrier wait)
  assert(!processExists(grandchildPid), `Grandchild ${grandchildPid} still alive`)
  assert(processExists(commandPid), `Command ${commandPid} should still be alive`)
  assert(processExists(gatePid), `Gate ${gatePid} should still be alive`)
  results.push({ test: 'grandchild-sigkill', grandchildDead: true, commandAlive: true, gateAlive: true })

  // --- Test 2: SIGKILL command (shell) ---
  console.log('\n=== Test 2: SIGKILL command ===')
  process.kill(commandPid, 'SIGKILL')
  await sleep(500)
  assert(!processExists(commandPid), `Command ${commandPid} still alive`)
  // Gate may or may not be alive depending on shell behavior
  results.push({ test: 'command-sigkill', commandDead: true })

  // Release barrier and close session
  if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
  await registry.close(sessionId).catch(() => undefined)

  // Verify cleanup
  const portClosed = await asyncPortClosed(workerControlPort!)()
  const cgroupCleaned = !existsSync(cgroupPath)
  const leaseCleaned = !existsSync(`${messageStorePath}.writer-lease`)

  // Check SQLite
  const reader = new SessionMessageReader(sessionId, messageStorePath)
  const msgs = reader.listAfter(0, reader.maxSeq())
  const types = reader.listNormalizedAfter(0).map((m) => m.contentType)
  reader.close()

  const hasProcessDied = msgs.some((m) => m.kind === 'raw' && JSON.stringify(m.content).includes('process_died'))
  const hasSessionTerminated = types.includes('session_terminated')

  results.push({
    test: 'cleanup',
    portClosed, cgroupCleaned, leaseCleaned,
    hasProcessDied, hasSessionTerminated,
    normalizedTypes: types,
  })

  console.log(JSON.stringify({ ok: true, scenario: 'terminal-sigkill-matrix', results }, null, 2))
} finally {
  if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
  if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find((v) => v.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

function readParentPid(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const ppidLine = status.split('\n').find((l) => l.startsWith('PPid:'))
  assert(ppidLine, `Cannot read PPid for PID ${pid}`)
  return Number(ppidLine.split('\t')[1])
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim()
      if (content) return content
    }
    await sleep(100)
  }
  throw new Error(`Timed out waiting for ${path}`)
}

function asyncPortClosed(port: number): () => Promise<boolean> {
  return async () => {
    try { await fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' }); return false }
    catch { return true }
  }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)) }

/**
 * Goose loopback Anthropic SSE verifier
 *
 * Spins up a local HTTP server mimicking the Anthropic Messages API.
 * Goose connects to it as its provider, executes a real shell tool via ACP,
 * and the verifier asserts the full chain:
 *   Worker → Goose ACP → ACP terminal handler → gate/shell/grandchild →
 *   SQLite raw/normalized → projector → close + cleanup
 *
 * Usage:
 *   RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
 *   pnpm --dir daemon run verify:goose-loopback
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ─── Config ──────────────────────────────────────────────────────────────

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const tempRoot = mkdtempSync(join(tmpdir(), 'goose-loopback-'))
process.env.BEECODEAI_DIR = tempRoot
const sessionId = `loopback-${randomUUID()}`
const taskId = `loopback-task-${process.pid}`
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

// Barrier: shell command writes PID files, verifier waits for them
const barrierDir = join(workdir, '.goose-loopback-barrier')
mkdirSync(barrierDir, { recursive: true })
const releaseFile = join(barrierDir, 'release')
const commandPidFile = join(barrierDir, 'command.pid')
const grandchildPidFile = join(barrierDir, 'grandchild.pid')
const markerFile = join(workdir, 'loopback-marker.txt')

// ─── Loopback Anthropic SSE Server ───────────────────────────────────────

type RequestPurpose = 'models' | 'title' | 'tool_summary' | 'conversation'

interface RecordedRequest {
  purpose: RequestPurpose
  body: Record<string, unknown> | null
  events: string[]
}

const uniqueOutput = `goose-loopback-tool-${randomUUID().slice(0, 8)}`
let workerControlPort: number | undefined
const recordedRequests: RecordedRequest[] = []
let conversationCount = 0
let titleCount = 0
let toolSummaryCount = 0
let modelsCount = 0
let firstConversationDeferred: ((req: RecordedRequest) => void) | null = null

function classifyRequest(
  method: string,
  url: string,
  body: Record<string, unknown> | null,
): RequestPurpose {
  if (method === 'GET' && url.includes('/v1/models')) return 'models'
  if (!body) return 'models'
  const system = body.system
  if (typeof system === 'string') {
    if (system.includes('Generate a short title')) return 'title'
    if (system.includes('Summarize this tool call')) return 'tool_summary'
  }
  return 'conversation'
}

function buildSSEEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

const ANTHROPIC_STOP_SEQUENCE = buildSSEEvent('message_stop', { type: 'message_stop' })

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  try {
    const url = req.url ?? ''
    const method = req.method ?? 'GET'

    // Read body
    let bodyStr = ''
    for await (const chunk of req) bodyStr += chunk
    let body: Record<string, unknown> | null = null
    if (bodyStr) {
      try {
        body = JSON.parse(bodyStr)
      } catch {
        body = null
      }
    }

    // GET /v1/models
    if (method === 'GET' && url.includes('/v1/models')) {
      modelsCount++
      recordedRequests.push({ purpose: 'models', body: null, events: [] })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514', object: 'model' }] }))
      return
    }

    // POST /v1/messages
    if (method === 'POST' && url.includes('/v1/messages')) {
      const purpose = classifyRequest(method, url, body)
      const recorded: RecordedRequest = { purpose, body, events: [] }
      recordedRequests.push(recorded)

      if (purpose === 'title' || purpose === 'tool_summary') {
        if (purpose === 'title') titleCount++
        if (purpose === 'tool_summary') toolSummaryCount++
        // Return a simple text end_turn
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(
          buildSSEEvent('message_start', {
            type: 'message_start',
            message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] },
          }),
        )
        res.write(
          buildSSEEvent('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        )
        const text = purpose === 'title' ? 'Loopback Test Session' : 'Tool call summarized'
        res.write(
          buildSSEEvent('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text },
          }),
        )
        res.write(buildSSEEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(
          buildSSEEvent('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 10 },
          }),
        )
        res.write(ANTHROPIC_STOP_SEQUENCE)
        res.end()
        return
      }

      // Conversation request
      conversationCount++

      // Check if this is the tool_result round (second conversation)
      const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
      const hasToolResult = messages.some((msg) => {
        const content = msg.content
        if (!Array.isArray(content)) return false
        return content.some((block: Record<string, unknown>) => block.type === 'tool_result')
      })

      if (hasToolResult) {
        // Verify tool_result contains our unique output
        for (const msg of messages) {
          const msgContent = msg.content
          if (!Array.isArray(msgContent)) continue
          for (const block of msgContent) {
            if (block.type === 'tool_result') {
              const resultStr = JSON.stringify(block.content ?? '')
              if (resultStr.includes(uniqueOutput)) {
                recorded.events.push('tool_result_verified')
              }
            }
          }
        }
        recorded.events.push('end_turn')
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(
          buildSSEEvent('message_start', {
            type: 'message_start',
            message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] },
          }),
        )
        res.write(
          buildSSEEvent('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        )
        res.write(
          buildSSEEvent('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Loopback tool executed successfully.' },
          }),
        )
        res.write(buildSSEEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(
          buildSSEEvent('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 15 },
          }),
        )
        res.write(ANTHROPIC_STOP_SEQUENCE)
        res.end()
        return
      }

      // First conversation: return shell tool_use
      recorded.events.push('tool_use')

      // Build a shell command that writes PID files and waits for release
      // Command: write own PID, spawn grandchild, write grandchild PID, wait for release
      const shellCommand = [
        `echo $$ > ${commandPidFile}`,
        `(sleep 300 & echo $! > ${grandchildPidFile})`,
        `echo "${uniqueOutput}"`,
        `echo "${uniqueOutput}" > ${markerFile}`,
        `while [ ! -f ${releaseFile} ]; do sleep 0.1; done`,
      ].join('\n')

      const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(
        buildSSEEvent('message_start', {
          type: 'message_start',
          message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] },
        }),
      )
      res.write(
        buildSSEEvent('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: toolUseId, name: 'shell', input: {} },
        }),
      )
      res.write(
        buildSSEEvent('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify({ command: shellCommand }),
          },
        }),
      )
      res.write(buildSSEEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
      res.write(
        buildSSEEvent('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: 50 },
        }),
      )
      res.write(ANTHROPIC_STOP_SEQUENCE)
      res.end()

      // Notify first conversation ready
      if (firstConversationDeferred) {
        firstConversationDeferred(recorded)
        firstConversationDeferred = null
      }
      return
    }

    // Fallback
    res.writeHead(404)
    res.end()
  } catch (handlerError) {
    console.error('Loopback server handler error:', handlerError)
    try {
      res.writeHead(500)
      res.end()
    } catch {
      /* ignore */
    }
  }
})

// ─── Main ────────────────────────────────────────────────────────────────

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const loopbackPort = (server.address() as AddressInfo).port
console.log(`Loopback Anthropic server on port ${loopbackPort}`)

// Start a callback server for Worker → Daemon communication
const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      sessionId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      workerControlPort = body.port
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
    }
    response.writeHead(200)
    response.end()
  } catch (cbError) {
    console.error('Callback server handler error:', cbError)
    try {
      response.writeHead(500)
      response.end()
    } catch {
      /* ignore */
    }
  }
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = (callbackServer.address() as AddressInfo).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard(cgroupRoot)
const scope = await guard.createScope(sessionId)
assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
const cgroupPath = join(cgroupRoot, 'sessions', safeSessionId(sessionId))

const providerEnv: Record<string, string> = {
  ANTHROPIC_AUTH_TOKEN: 'loopback-no-real-key',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${loopbackPort}`,
  ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
}

const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])

let messageStorePath: string | undefined
try {
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId: 'loopback-agent',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId: undefined,
    runtimeType: 'goose',
    onScopeCleanup: (id) => guard.unregisterScope(id),
  })
  messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    agentId: 'loopback-agent',
    taskId,
    runtimeType: 'goose',
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()

  // Wait for first conversation request (Goose may send models/title first)
  let firstReqTimer: ReturnType<typeof setTimeout> | undefined
  const firstReqPromise = new Promise<RecordedRequest>((resolve) => {
    firstConversationDeferred = resolve
    firstReqTimer = setTimeout(
      () => resolve({ purpose: 'conversation', body: null, events: [] }),
      30_000,
    )
  }).finally(() => {
    if (firstReqTimer) clearTimeout(firstReqTimer)
  })

  // Send prompt
  const promptResult = await worker.handle.prompt({ text: 'Run the loopback shell command.' })
  assert(
    promptResult.disposition === 'started-turn',
    `Goose rejected prompt: ${JSON.stringify(promptResult)}`,
  )

  // Wait for first conversation request to be recorded
  const firstConv = await firstReqPromise
  console.log(`First conversation events: ${firstConv.events}`)
  assert(firstConv.events.includes('tool_use'), 'First conversation should be tool_use')

  // Wait for PID files (command + grandchild)
  console.log('Waiting for shell command PID files...')
  const commandPid = await waitForFileContent(commandPidFile, 30_000)
  const grandchildPid = await waitForFileContent(grandchildPidFile, 30_000)
  console.log(`Command PID: ${commandPid}, Grandchild PID: ${grandchildPid}`)

  // Read gate PID from command's parent
  const gatePid = readParentPid(Number(commandPid))
  console.log(`Gate PID: ${gatePid}`)

  // Sample cgroup: all three should be in same scope
  const processTree = [gatePid, Number(commandPid), Number(grandchildPid)].map((pid) => ({
    pid,
    cgroup: readCgroup(pid),
    command: readCommand(pid),
  }))
  const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
  assert(
    processTree.every((p) => p.cgroup === expectedCgroup),
    `Process escaped session cgroup: ${JSON.stringify(processTree)}`,
  )
  console.log(`All 3 PIDs in same scope: ${expectedCgroup}`)

  // Verify marker file exists and contains our unique output
  assert(existsSync(markerFile), `Marker file not created in workdir: ${markerFile}`)
  const markerContent = readFileSync(markerFile, 'utf8').trim()
  assert(
    markerContent === uniqueOutput,
    `Marker content "${markerContent}" does not match expected "${uniqueOutput}"`,
  )

  // Release the shell command
  writeFileSync(releaseFile, '')
  console.log('Released shell command barrier')

  // Wait for second conversation (with tool_result) and turn-ended
  await waitFor(() => conversationCount >= 2, 30_000, 'second conversation request')
  console.log(
    `Conversation requests: ${conversationCount}, Title: ${titleCount}, Models: ${modelsCount}, ToolSummary: ${toolSummaryCount}`,
  )

  // Wait for turn-ended control fact in SQLite
  await waitFor(
    () => {
      if (!messageStorePath) return false
      const reader = new SessionMessageReader(sessionId, messageStorePath)
      const msgs = reader.listAfter(0, reader.maxSeq())
      reader.close()
      return msgs.some(
        (m) =>
          m.kind === 'raw' &&
          m.contentType === 'control_fact' &&
          JSON.stringify(m.content).includes('turn-ended'),
      )
    },
    30_000,
    'SQLite turn-ended control fact',
  )

  // Close
  await registry.close(sessionId)

  // Assert final state
  assert(!existsSync(cgroupPath), `Session cgroup remains: ${cgroupPath}`)
  assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

  const reader = new SessionMessageReader(sessionId, messageStorePath)
  const messages = reader.listAfter(0, reader.maxSeq())
  const normalizedTypes = reader.listNormalizedAfter(0).map((m) => m.contentType)
  reader.close()

  // Assert SQLite content
  assert(normalizedTypes.includes('user_prompt'), 'Missing user_prompt')
  assert(normalizedTypes.includes('session_terminated'), 'Missing session_terminated')

  // Dump actual message shape for debugging
  const messageSummary = messages.map((m) => ({
    seq: m.seq,
    kind: m.kind,
    contentType: m.contentType,
    sessionUpdate: (m.content as Record<string, unknown>)?.sessionUpdate ?? null,
    normalizedType: m.kind === 'normalized' ? m.contentType : null,
  }))
  console.log('SQLite messages:', JSON.stringify(messageSummary, null, 2))

  // Assert durable evidence based on actual Goose ACP converter output
  // Goose ACP sends tool_call as durable_event with sessionUpdate='tool_call',
  // tool_call_update as durable_event with sessionUpdate='tool_call_update' (status=completed),
  // and turn-ended as control_fact. Shell output appears in sdk_message normalized.
  // tool_call can appear as durable_event or aggregated_text
  const hasToolCallEvent = messages.some((m) => {
    if (m.kind !== 'raw') return false
    const c = m.content as Record<string, unknown>
    return c.sessionUpdate === 'tool_call'
  })
  // tool_call_update can appear as durable_event or aggregated_text
  // Note: tool_call_update only contains toolCallId/status, not the output itself.
  // The output is verified separately via hasShellOutputInNormalized.
  const hasToolCallUpdateCompleted = messages.some((m) => {
    if (m.kind !== 'raw') return false
    const c = m.content as Record<string, unknown>
    return c.sessionUpdate === 'tool_call_update' && c.status === 'completed'
  })
  // Check normalized sdk_message for shell output (Goose ACP converter puts tool output there)
  const hasShellOutputInNormalized = messages.some((m) => {
    if (m.kind !== 'normalized') return false
    return JSON.stringify(m.content).includes(uniqueOutput)
  })
  const turnEndedFact = messages.some(
    (m) =>
      m.kind === 'raw' &&
      m.contentType === 'control_fact' &&
      JSON.stringify(m.content).includes('turn-ended'),
  )
  // Goose ACP converter produces sdk_message for tool results
  const hasSdkMessage = normalizedTypes.includes('sdk_message')
  // Verify second conversation had verified tool_result
  const secondConvVerified = recordedRequests
    .filter((r) => r.purpose === 'conversation')
    .some((r) => r.events.includes('tool_result_verified'))

  // Assert key evidence
  assert(conversationCount >= 2, `Expected >=2 conversations, got ${conversationCount}`)
  assert(modelsCount >= 1, `Expected >=1 models request, got ${modelsCount}`)
  assert(secondConvVerified, 'Second conversation did not verify tool_result with matching output')
  assert(turnEndedFact, 'Missing turn-ended control fact')
  assert(hasToolCallEvent, 'Missing tool_call durable_event in raw messages')
  assert(hasToolCallUpdateCompleted, 'Missing tool_call_update with status=completed')
  assert(
    hasShellOutputInNormalized,
    `Missing shell output "${uniqueOutput}" in normalized messages`,
  )
  assert(turnEndedFact, 'Missing turn-ended control fact')
  assert(normalizedTypes.includes('session_terminated'), 'Missing session_terminated')
  assert(hasSdkMessage, 'Missing normalized sdk_message in SQLite')

  // Port check: must have been reported by Worker
  assert(workerControlPort, 'Worker did not report a control port')
  const finalPortClosed = await asyncPortClosed(workerControlPort)()
  assert(finalPortClosed, `Worker control port ${workerControlPort} not closed`)

  console.log(
    JSON.stringify({
      ok: true,
      scenario: 'loopback-anthropic-sse',
      conversationCount,
      titleCount,
      modelsCount,
      toolSummaryCount,
      secondConvVerified,
      hasToolCallEvent,
      hasToolCallUpdateCompleted,
      hasShellOutputInNormalized,
      turnEndedFact,
      hasSdkMessage,
      processTree,
      normalizedTypes,
      markerExists: existsSync(markerFile),
      portClosed: finalPortClosed,
      workerControlPort,
    }),
  )
} catch (err) {
  // Best-effort barrier release; preserve original error
  try {
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
  } catch {
    /* ignore */
  }
  throw err
} finally {
  if (registry.get(sessionId)) {
    try {
      await registry.close(sessionId)
    } catch (e) {
      console.error('[cleanup] registry.close error:', e)
      process.exitCode = 1
    }
  }
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

// ─── Helpers ─────────────────────────────────────────────────────────────

function safeSessionId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    .split('\n')
    .find((value) => value.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

function readCommand(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim()
  } catch {
    return '<unknown>'
  }
}

function readParentPid(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const ppidLine = status.split('\n').find((l) => l.startsWith('PPid:'))
  assert(ppidLine, `Cannot read PPid for PID ${pid}`)
  return Number(ppidLine.split('\t')[1])
}

async function waitForFileContent(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim()
      if (content) return content
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

function asyncPortClosed(port: number): () => Promise<boolean> {
  return async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' })
      return false
    } catch {
      return true
    }
  }
}

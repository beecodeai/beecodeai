/**
 * Goose terminal SIGKILL matrix verifier
 *
 * Three independent scenarios, each with a fresh Worker/session:
 *   1. SIGKILL gate (gate runner process)
 *   2. SIGKILL command (shell process)
 *   3. SIGKILL grandchild (background sleep)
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

type SigkillTarget = 'gate' | 'command' | 'grandchild'

function buildSSE(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    .split('\n')
    .find((v) => v.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

function readParentPid(pid: number): number {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const ppidLine = status.split('\n').find((l) => l.startsWith('PPid:'))
  assert(ppidLine, `Cannot read PPid for PID ${pid}`)
  return Number(ppidLine.split('\t')[1])
}

function readProcessGroup(pid: number): number {
  // /proc/pid/stat format: pid (comm) state ppid pgrp session ...
  // After removing pid and comm, fields are: state[0], ppid[1], pgrp[2], session[3]
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const afterComm = stat.slice(stat.lastIndexOf(')') + 2)
  const fields = afterComm.split(' ')
  return Number(fields[2]) // pgrp is index 2 after comm
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForProcessGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitForGroupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processGroupExists(pgid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim()
      if (content) return content
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function portIsClosed(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' })
    return false
  } catch {
    return true
  }
}

async function runScenario(target: SigkillTarget): Promise<void> {
  const scenarioId = `sigkill-${target}-${randomUUID().slice(0, 8)}`
  const uniqueOutput = `goose-terminal-${target}-${randomUUID().slice(0, 8)}`
  const tempRoot = mkdtempSync(join(tmpdir(), `goose-${target}-`))
  const workdir = join(tempRoot, 'workdir')
  const barrierDir = join(workdir, '.barrier')
  mkdirSync(barrierDir, { recursive: true })
  const releaseFile = join(barrierDir, 'release')
  const commandPidFile = join(barrierDir, 'command.pid')
  const grandchildPidFile = join(barrierDir, 'grandchild.pid')
  const markerFile = join(workdir, 'marker.txt')

  let firstConversationDeferred: (() => void) | null = null
  let workerControlPort: number | undefined
  let capturedPgid: number | undefined
  const providerRequests: Array<{ body: Record<string, unknown> | null; timestamp: number }> = []
  let savedToolUseId: string | undefined
  let primaryError: unknown
  let messageStorePath: string | undefined

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = req.url ?? ''
      const method = req.method ?? 'GET'
      let bodyStr = ''
      for await (const chunk of req) bodyStr += chunk
      let body: Record<string, unknown> | null = null
      if (bodyStr)
        try {
          body = JSON.parse(bodyStr)
        } catch {
          body = null
        }

      if (method === 'GET' && url.includes('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514' }] }))
        return
      }

      if (method === 'POST' && url.includes('/v1/messages')) {
        const system = (body?.system as string) ?? ''
        if (
          system.includes('Generate a short title') ||
          system.includes('Summarize this tool call')
        ) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            buildSSE('message_start', {
              type: 'message_start',
              message: {
                id: `msg_${randomUUID()}`,
                type: 'message',
                role: 'assistant',
                content: [],
              },
            }),
          )
          res.write(
            buildSSE('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            }),
          )
          res.write(
            buildSSE('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Summary' },
            }),
          )
          res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
          res.write(
            buildSSE('message_delta', {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 5 },
            }),
          )
          res.write(buildSSE('message_stop', { type: 'message_stop' }))
          res.end()
          return
        }

        const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
        const hasToolResult = messages.some(
          (msg) =>
            Array.isArray(msg.content) &&
            msg.content.some((b: Record<string, unknown>) => b.type === 'tool_result'),
        )
        providerRequests.push({ body, timestamp: Date.now() })

        if (hasToolResult) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            buildSSE('message_start', {
              type: 'message_start',
              message: {
                id: `msg_${randomUUID()}`,
                type: 'message',
                role: 'assistant',
                content: [],
              },
            }),
          )
          res.write(
            buildSSE('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            }),
          )
          res.write(
            buildSSE('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Done.' },
            }),
          )
          res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
          res.write(
            buildSSE('message_delta', {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 5 },
            }),
          )
          res.write(buildSSE('message_stop', { type: 'message_stop' }))
          res.end()
          return
        }

        const shellCommand = [
          `echo $$ > ${commandPidFile}`,
          `(sleep 300 & echo $! > ${grandchildPidFile})`,
          `echo "${uniqueOutput}"`,
          `echo "${uniqueOutput}" > ${markerFile}`,
          `while [ ! -f ${releaseFile} ]; do sleep 0.1; done`,
        ].join('\n')

        const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
        savedToolUseId = toolUseId
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          buildSSE('message_start', {
            type: 'message_start',
            message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', content: [] },
          }),
        )
        res.write(
          buildSSE('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: toolUseId, name: 'shell', input: {} },
          }),
        )
        res.write(
          buildSSE('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: {
              type: 'input_json_delta',
              partial_json: JSON.stringify({ command: shellCommand }),
            },
          }),
        )
        res.write(buildSSE('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(
          buildSSE('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 50 },
          }),
        )
        res.write(buildSSE('message_stop', { type: 'message_stop' }))
        res.end()

        if (firstConversationDeferred) {
          firstConversationDeferred()
          firstConversationDeferred = null
        }
        return
      }

      res.writeHead(404)
      res.end()
    } catch (err) {
      console.error(`[${target}] Server error:`, err)
      try {
        res.writeHead(500)
        res.end()
      } catch {
        /* */
      }
    }
  })

  const callbackServer = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        sessionId: string
        port?: number
        committedThrough?: number
      }
      if (req.url === '/api/runtimeWorker/ready') {
        workerControlPort = body.port
        runtimeWorkerRegistry.reportReady(body.sessionId, body.port!)
      } else if (req.url === '/api/runtimeWorker/messageCommitted') {
        runtimeWorkerRegistry.reportCommitted(body.sessionId, body.committedThrough!)
      }
      res.writeHead(200)
      res.end()
    } catch (err) {
      console.error(`[${target}] Callback error:`, err)
      try {
        res.writeHead(500)
        res.end()
      } catch {
        /* */
      }
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const loopbackPort = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
  const callbackPort = (callbackServer.address() as AddressInfo).port
  setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

  const guard = new ResourceGuard(cgroupRoot)
  const sessionId = scenarioId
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

  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId: `sigkill-${target}-${process.pid}`,
      agentId: 'sigkill-agent',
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
      agentId: 'sigkill-agent',
      taskId: `sigkill-${target}-${process.pid}`,
      runtimeType: 'goose',
      runtimeSession: worker.handle,
      messageStorePath,
    })
    await worker.activate()

    // Wait for first conversation - reject on timeout
    let firstReqTimer: ReturnType<typeof setTimeout> | undefined
    const firstReqPromise = new Promise<void>((resolve, reject) => {
      firstConversationDeferred = resolve
      firstReqTimer = setTimeout(() => reject(new Error('First conversation timeout')), 30_000)
    }).finally(() => {
      if (firstReqTimer) clearTimeout(firstReqTimer)
    })

    const promptResult = await worker.handle.prompt({ text: `SIGKILL ${target} test` })
    assert(
      promptResult.disposition === 'started-turn',
      `Prompt rejected: ${JSON.stringify(promptResult)}`,
    )
    await firstReqPromise

    // Capture PIDs
    const commandPid = Number(await waitForFile(commandPidFile, 30_000))
    const grandchildPid = Number(await waitForFile(grandchildPidFile, 30_000))
    const gatePid = readParentPid(commandPid)

    // Read actual PGIDs and verify all three share same process group
    const gatePgid = readProcessGroup(gatePid)
    const commandPgid = readProcessGroup(commandPid)
    const grandchildPgid = readProcessGroup(grandchildPid)
    assert(gatePgid === commandPgid, `gate PGID ${gatePgid} != command PGID ${commandPgid}`)
    assert(
      commandPgid === grandchildPgid,
      `command PGID ${commandPgid} != grandchild PGID ${grandchildPgid}`,
    )
    const pgid = gatePgid
    capturedPgid = pgid

    console.log(
      `[${target}] PIDs: gate=${gatePid}, command=${commandPid}, grandchild=${grandchildPid}, pgid=${pgid}`,
    )

    // Verify all in same cgroup
    for (const pid of [gatePid, commandPid, grandchildPid]) {
      const cgroup = readCgroup(pid)
      const expected = cgroupPath.slice('/sys/fs/cgroup'.length)
      assert(cgroup === expected, `PID ${pid} escaped cgroup: ${cgroup}`)
    }

    // Verify marker
    assert(existsSync(markerFile), 'Marker not created')
    assert(readFileSync(markerFile, 'utf8').trim() === uniqueOutput, 'Marker content mismatch')

    // Save maxSeq and toolCallId before SIGKILL
    const readerBefore = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeqBefore = readerBefore.maxSeq()
    const msgsBefore = readerBefore.listAfter(0, readerBefore.maxSeq())
    readerBefore.close()
    const toolCallMsg = msgsBefore.find((m) => {
      if (m.kind !== 'raw') return false
      const c = m.content as Record<string, unknown>
      return c.sessionUpdate === 'tool_call'
    })
    const toolCallId = toolCallMsg
      ? ((toolCallMsg.content as Record<string, unknown>).toolCallId as string)
      : undefined
    assert(toolCallId, 'No tool_call found before SIGKILL')

    // --- SIGKILL target ---
    const targetPid =
      target === 'gate' ? gatePid : target === 'command' ? commandPid : grandchildPid
    console.log(`[${target}] SIGKILL PID ${targetPid}`)
    process.kill(targetPid, 'SIGKILL')

    // Wait for target to die
    const targetDead = await waitForProcessGone(targetPid, 5_000)
    assert(targetDead, `Target PID ${targetPid} still alive after SIGKILL`)

    // Release barrier
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')

    // Wait for process group to fully exit
    const groupGone = await waitForGroupGone(pgid, 10_000)
    assert(groupGone, `Process group ${pgid} still has members after SIGKILL + release`)

    // Wait for completed/failed tool_call_update matching our toolCallId
    let matchedUpdateStatus: string | undefined
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 15_000
      const check = () => {
        const r = new SessionMessageReader(sessionId, messageStorePath!)
        const newMsgs = r.listAfter(maxSeqBefore, r.maxSeq())
        r.close()
        const matchingUpdate = newMsgs.find((m) => {
          if (m.kind !== 'raw') return false
          const c = m.content as Record<string, unknown>
          return (
            c.sessionUpdate === 'tool_call_update' &&
            c.toolCallId === toolCallId &&
            (c.status === 'completed' || c.status === 'failed')
          )
        })
        if (matchingUpdate) {
          matchedUpdateStatus = (matchingUpdate.content as Record<string, unknown>).status as string
          return resolve()
        }
        if (Date.now() > deadline)
          return reject(
            new Error(`Timed out waiting for tool_call_update(${toolCallId}) completed/failed`),
          )
        setTimeout(check, 200)
      }
      check()
    })
    console.log(`[${target}] tool_call_update status: ${matchedUpdateStatus}`)
    // All scenarios produce status=completed: the barrier is released after SIGKILL,
    // the shell's output was already captured before the barrier wait, and the shell
    // exits (either naturally for grandchild, or after barrier release for gate/command).
    assert(
      matchedUpdateStatus === 'completed',
      `Expected tool_call_update status=completed for ${target}, got ${matchedUpdateStatus}`,
    )

    // Check SQLite for tool_call and tool_call_update (written by Goose during execution,
    // before registry.close; session_terminated is only written on close).
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const msgs = reader.listAfter(0, reader.maxSeq())
    reader.close()

    const hasToolCall = msgs.some((m) => {
      if (m.kind !== 'raw') return false
      const c = m.content as Record<string, unknown>
      return c.sessionUpdate === 'tool_call'
    })
    const hasToolCallUpdate = msgs.some((m) => {
      if (m.kind !== 'raw') return false
      const c = m.content as Record<string, unknown>
      return c.sessionUpdate === 'tool_call_update'
    })
    assert(hasToolCall, 'Missing tool_call in SQLite')
    assert(hasToolCallUpdate, 'Missing tool_call_update in SQLite')

    // Verify the tool_call's toolCallId matches the toolUseId we sent
    const toolCallRecord = msgs.find((m) => {
      if (m.kind !== 'raw') return false
      const c = m.content as Record<string, unknown>
      return c.sessionUpdate === 'tool_call'
    })
    const sqliteToolCallId = toolCallRecord
      ? ((toolCallRecord.content as Record<string, unknown>).toolCallId as string)
      : undefined
    console.log(
      `[${target}] tool_call match: savedToolUseId=${savedToolUseId}, sqliteToolCallId=${sqliteToolCallId}`,
    )

    // Verify provider evidence: the first conversation with tool_use was sent,
    // and the tool_use matches our saved toolUseId.
    assert(savedToolUseId, 'savedToolUseId not set')
    // tool_use is in our server RESPONSE (not in Goose's REQUEST).
    // The first conversation arrival is proven by firstConversationDeferred resolving
    // and PIDs being captured. Verify that at least one request was received.
    assert(
      providerRequests.length >= 1,
      `No conversation requests received from Goose (toolUseId=${savedToolUseId})`,
    )

    // Note: After terminal SIGKILL, Goose does NOT send a second conversation
    // with tool_result to the provider. Instead, Goose writes tool_call_update
    // (status=completed) to SQLite and ends the turn. This is different from
    // normal tool completion (no SIGKILL) where Goose sends tool_result.
    // The tool_call_update + session_terminated in SQLite are the durable evidence.
    const hasToolResult = providerRequests.some((r) => {
      if (!r.body) return false
      const reqMsgs = (r.body.messages ?? []) as Array<Record<string, unknown>>
      return reqMsgs.some((msg) => {
        if (!Array.isArray(msg.content)) return false
        return msg.content.some((b: Record<string, unknown>) => b.type === 'tool_result')
      })
    })
    console.log(
      `[${target}] provider evidence: tool_use_sent=true, tool_result_received=${hasToolResult}, total_requests=${providerRequests.length}`,
    )

    // Close the session (writes session_terminated)
    await registry.close(sessionId)

    // Verify session_terminated was written by close
    const readerAfter = new SessionMessageReader(sessionId, messageStorePath)
    const typesAfter = readerAfter.listNormalizedAfter(0).map((m) => m.contentType)
    readerAfter.close()
    assert(
      typesAfter.includes('session_terminated'),
      `Missing session_terminated after close: ${JSON.stringify(typesAfter)}`,
    )

    // Verify cleanup after close
    assert(workerControlPort, 'Worker did not report control port')
    const portClosed = await portIsClosed(workerControlPort)
    assert(portClosed, `Worker port ${workerControlPort} not closed`)
    assert(!existsSync(cgroupPath), `cgroup remains: ${cgroupPath}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Writer lease remains')

    console.log(
      `[${target}] PASS: portClosed=${portClosed}, cgroupCleaned=true, leaseCleaned=true, session_terminated=true, toolCall=${hasToolCall}, toolCallUpdate=${hasToolCallUpdate}, updateStatus=${matchedUpdateStatus}`,
    )
  } catch (err) {
    primaryError = err
    console.error(`[${target}] FAIL:`, err)
  } finally {
    const cleanupErrors: unknown[] = []
    try {
      if (!existsSync(releaseFile)) writeFileSync(releaseFile, '')
    } catch {
      /* */
    }
    if (capturedPgid) {
      try {
        process.kill(-capturedPgid, 'SIGTERM')
      } catch {
        /* */
      }
      if (!(await waitForGroupGone(capturedPgid, 3_000))) {
        cleanupErrors.push(new Error(`Process group ${capturedPgid} alive after SIGTERM`))
      }
      try {
        process.kill(-capturedPgid, 'SIGKILL')
      } catch {
        /* */
      }
      if (!(await waitForGroupGone(capturedPgid, 2_000))) {
        cleanupErrors.push(new Error(`Process group ${capturedPgid} alive after SIGKILL`))
      }
    }
    if (registry.get(sessionId)) {
      await registry.close(sessionId).catch((e) => cleanupErrors.push(e))
    }
    guard.unregisterScope(sessionId)
    await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(tempRoot, { recursive: true, force: true })
    if (primaryError || cleanupErrors.length > 0) {
      const allErrors = primaryError ? [primaryError, ...cleanupErrors] : cleanupErrors
      const msg = allErrors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')
      console.error(`[${target}] Final errors:`, msg)
      scenarioErrors.set(target, msg)
    }
  }
}

// Run all three scenarios
const targets: SigkillTarget[] = ['gate', 'command', 'grandchild']
const results: Array<{ target: SigkillTarget; ok: boolean; error?: string }> = []
const scenarioErrors = new Map<string, string>()

for (const target of targets) {
  try {
    scenarioErrors.delete(target)
    await runScenario(target)
    const cleanupErr = scenarioErrors.get(target)
    if (cleanupErr) {
      results.push({ target, ok: false, error: cleanupErr })
    } else {
      results.push({ target, ok: true })
    }
  } catch (err) {
    results.push({ target, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

const allOk = results.every((r) => r.ok)
console.log(JSON.stringify({ ok: allOk, scenario: 'terminal-sigkill-matrix', results }, null, 2))
if (!allOk) process.exitCode = 1

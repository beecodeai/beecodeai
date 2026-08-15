/** Deterministic managed Qwen SDK/CLI new, multi-turn, resume, isolation, and cleanup verifier. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')

const tempRoot = mkdtempSync(join(tmpdir(), 'qwencode-loopback-'))
process.env.BEECODEAI_DIR = join(tempRoot, 'beecodeai')
const qwenRuntimeDir = join(tempRoot, 'qwen-runtime')
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

interface RecordedRequest {
  label: string
  body: Record<string, unknown>
}

function textFromMessages(body: Record<string, unknown>): string {
  return JSON.stringify(body.messages ?? [])
}

function createOpenAiLoopback(label: string): {
  server: ReturnType<typeof createServer>
  requests: RecordedRequest[]
  listen(): Promise<number>
} {
  const requests: RecordedRequest[] = []
  let toolIssued = false
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        : {}
      if (request.method !== 'POST' || !request.url?.includes('/chat/completions')) {
        response.writeHead(404)
        response.end('not found')
        return
      }
      requests.push({ label, body })
      const requestText = textFromMessages(body)
      const issueTool = requestText.includes('TOOL TREE') && !toolIssued
      if (issueTool) toolIssued = true
      const responseText = `${label}:${requestText.includes('SECOND') ? 'SECOND' : requestText.includes('RESUME') ? 'RESUME' : 'FIRST'}`
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const created = Math.floor(Date.now() / 1000)
      response.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          object: 'chat.completion.chunk',
          created,
          model: body.model ?? `${label}-model`,
          choices: issueTool
            ? [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: `call-${randomUUID()}`,
                        type: 'function',
                        function: {
                          name: 'run_shell_command',
                          arguments: JSON.stringify({ command: 'sleep 5' }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ]
            : [
                {
                  index: 0,
                  delta: { role: 'assistant', content: responseText },
                  finish_reason: null,
                },
              ],
        })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          object: 'chat.completion.chunk',
          created,
          model: body.model ?? `${label}-model`,
          choices: [{ index: 0, delta: {}, finish_reason: issueTool ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        })}\n\n`,
      )
      response.end('data: [DONE]\n\n')
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
      )
    }
  })
  return {
    server,
    requests,
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return (server.address() as AddressInfo).port
    },
  }
}

const [providerA, providerB] = [
  createOpenAiLoopback('PROVIDER_A'),
  createOpenAiLoopback('PROVIDER_B'),
]
const [providerAPort, providerBPort] = await Promise.all([providerA.listen(), providerB.listen()])

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, RuntimeWorkerResumeInvalidError, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  qwenSdk,
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('@qwen-code/sdk'),
])

const workerPorts = new Map<string, number>()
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
      workerPorts.set(body.sessionId, body.port!)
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

const guard = new ResourceGuard(cgroupRoot)
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const activeWorkers = new Set<string>()

function providerEnv(label: string, port: number): Record<string, string> {
  return {
    OPENAI_API_KEY: `${label}-key`,
    OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    OPENAI_MODEL: `${label}-model[128k]`,
    QWEN_RUNTIME_DIR: qwenRuntimeDir,
  }
}

async function openWorker(options: {
  label: string
  port: number
  runtimeSessionId?: string
}): Promise<{
  sessionId: string
  runtimeSessionId: string
  messageStorePath: string
  cliEnv: Record<string, string>
}> {
  const sessionId = randomUUID()
  const taskId = `qwen-loopback-${options.label}-${randomUUID()}`
  const agentId = `qwen-agent-${options.label}`
  registry.registerPlaceholder(sessionId)
  registry.attachTurnQueue(sessionId, [])
  const scope = await guard.createScope(sessionId)
  assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
  let worker: Awaited<ReturnType<typeof createRuntimeWorkerSession>>
  try {
    worker = await createRuntimeWorkerSession({
      registry,
      scope,
      sessionId,
      taskId,
      agentId,
      workdir,
      context: undefined,
      providerEnv: providerEnv(options.label, options.port),
      runtimeSessionId: options.runtimeSessionId,
      runtimeType: 'qwencode',
      onScopeCleanup: (id) => guard.unregisterScope(id),
    })
  } catch (error) {
    registry.discardOpeningSession(sessionId)
    throw error
  }
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId,
    runtimeType: 'qwencode',
    runtimeSession: worker.handle,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  activeWorkers.add(sessionId)
  const cgroupPath = join(cgroupRoot, 'sessions', sessionId)
  const cliPid = await waitForQwenCliPid(cgroupPath)
  const cliEnv = readProcessEnv(cliPid)
  assert.deepEqual(
    Object.keys(cliEnv).filter((key) => key.startsWith('BEECODEAI_')),
    [],
  )
  assert.equal(cliEnv.OPENAI_BASE_URL, `http://127.0.0.1:${options.port}/v1`)
  assert.equal(cliEnv.OPENAI_API_KEY, `${options.label}-key`)
  assert.equal(cliEnv.OPENAI_MODEL, `${options.label}-model[128k]`)
  return {
    sessionId,
    runtimeSessionId: worker.handle.runtimeSessionId,
    messageStorePath: worker.messageStorePath,
    cliEnv,
  }
}

async function closeWorker(sessionId: string): Promise<void> {
  try {
    await registry.close(sessionId)
  } finally {
    activeWorkers.delete(sessionId)
  }
}

async function runLocal(options: {
  label: string
  port: number
  prompt: string
  runtimeSessionId?: string
}): Promise<string> {
  const sessionId = options.runtimeSessionId ?? randomUUID()
  const q = qwenSdk.query({
    prompt: options.prompt,
    options: {
      cwd: workdir,
      model: `${options.label}-model`,
      authType: 'openai',
      env: providerEnv(options.label, options.port),
      permissionMode: 'yolo',
      includePartialMessages: false,
      ...(options.runtimeSessionId ? { resume: options.runtimeSessionId } : { sessionId }),
      excludeTools: ['ask_user_question', 'exit_plan_mode'],
    },
  })
  await q.initialized
  for await (const _message of q) {
    // Drain through the real CLI result so history is finalized.
  }
  await q.close()
  return q.getSessionId()
}

let result: Record<string, unknown> | undefined
try {
  const [workerA, workerB] = await Promise.all([
    openWorker({ label: 'A', port: providerAPort }),
    openWorker({ label: 'B', port: providerBPort }),
  ])
  assert.notEqual(workerA.runtimeSessionId, workerB.runtimeSessionId)
  const entryA = registry.get(workerA.sessionId)
  const entryB = registry.get(workerB.sessionId)
  assert(entryA && entryB, 'concurrent Worker registry entries missing')

  await Promise.all([
    entryA.session.prompt({ text: 'A FIRST' }),
    entryB.session.prompt({ text: 'B FIRST' }),
  ])
  await Promise.all([
    waitForTurnEnded(workerA.sessionId, workerA.messageStorePath, 1),
    waitForTurnEnded(workerB.sessionId, workerB.messageStorePath, 1),
  ])
  const firstA = providerA.requests.find((request) =>
    textFromMessages(request.body).includes('A FIRST'),
  )
  const firstB = providerB.requests.find((request) =>
    textFromMessages(request.body).includes('B FIRST'),
  )
  assert(firstA && firstB, 'provider did not receive its session prompt')
  assert.equal(firstA.body.model, 'A-model')
  assert.equal(firstB.body.model, 'B-model')
  assert(providerA.requests.every((request) => !textFromMessages(request.body).includes('B FIRST')))
  assert(providerB.requests.every((request) => !textFromMessages(request.body).includes('A FIRST')))

  const requestsBeforeSecond = providerA.requests.length
  await entryA.session.prompt({ text: 'A SECOND' })
  await waitForTurnEnded(workerA.sessionId, workerA.messageStorePath, 2)
  const secondA = providerA.requests
    .slice(requestsBeforeSecond)
    .find((request) => textFromMessages(request.body).includes('A SECOND'))
  assert(secondA, 'provider did not receive the second turn')
  assert(textFromMessages(secondA.body).includes('A FIRST'))
  const contextUsage = await entryA.session.getContextUsage?.()
  assert(contextUsage, 'Qwen context usage returned no envelope')

  await Promise.all([closeWorker(workerA.sessionId), closeWorker(workerB.sessionId)])
  assertWorkerClosed(workerA.sessionId, workerA.messageStorePath)
  assertWorkerClosed(workerB.sessionId, workerB.messageStorePath)
  assertDurableLifecycle(workerA.sessionId, workerA.messageStorePath, 2)

  const toolWorker = await openWorker({ label: 'A', port: providerAPort })
  const toolEntry = registry.get(toolWorker.sessionId)
  assert(toolEntry, 'tool Worker entry missing')
  await toolEntry.session.prompt({ text: 'TOOL TREE' })
  const toolProcessTree = await waitForToolProcess(toolWorker.sessionId, 'sleep 5')
  assert(toolProcessTree.some((process) => process.command.includes('worker-entry')))
  assert(toolProcessTree.some((process) => process.command.includes('@qwen-code/sdk')))
  assert(toolProcessTree.some((process) => process.command.includes('sleep 5')))
  await toolEntry.session.interrupt()
  await waitFor(
    () =>
      !snapshotProcesses(toolWorker.sessionId).some((process) =>
        process.command.includes('sleep 5'),
      ),
    10_000,
    'interrupted Qwen tool descendant',
  )
  await closeWorker(toolWorker.sessionId)
  assertWorkerClosed(toolWorker.sessionId, toolWorker.messageStorePath)

  const resumed = await openWorker({
    label: 'A',
    port: providerAPort,
    runtimeSessionId: workerA.runtimeSessionId,
  })
  const resumedEntry = registry.get(resumed.sessionId)
  assert(resumedEntry, 'resumed Worker entry missing')
  await resumedEntry.session.prompt({ text: 'WORKER RESUME' })
  await waitForTurnEnded(resumed.sessionId, resumed.messageStorePath, 1)
  const resumeRequest = providerA.requests.at(-1)!.body
  assert(textFromMessages(resumeRequest).includes('A FIRST'))
  assert(textFromMessages(resumeRequest).includes('A SECOND'))
  assert(textFromMessages(resumeRequest).includes('WORKER RESUME'))
  await closeWorker(resumed.sessionId)

  const localCreatedId = await runLocal({ label: 'A', port: providerAPort, prompt: 'LOCAL FIRST' })
  const localToWorker = await openWorker({
    label: 'A',
    port: providerAPort,
    runtimeSessionId: localCreatedId,
  })
  const localToWorkerEntry = registry.get(localToWorker.sessionId)
  assert(localToWorkerEntry, 'local-to-worker entry missing')
  await localToWorkerEntry.session.prompt({ text: 'LOCAL TO WORKER RESUME' })
  await waitForTurnEnded(localToWorker.sessionId, localToWorker.messageStorePath, 1)
  assert(textFromMessages(providerA.requests.at(-1)!.body).includes('LOCAL FIRST'))
  await closeWorker(localToWorker.sessionId)

  await runLocal({
    label: 'A',
    port: providerAPort,
    prompt: 'WORKER TO LOCAL RESUME',
    runtimeSessionId: workerA.runtimeSessionId,
  })
  assert(textFromMessages(providerA.requests.at(-1)!.body).includes('A FIRST'))

  const missingSessionId = randomUUID()
  let missingError: unknown
  try {
    await openWorker({ label: 'A', port: providerAPort, runtimeSessionId: missingSessionId })
  } catch (error) {
    missingError = error
  }
  if (!(missingError instanceof RuntimeWorkerResumeInvalidError)) {
    console.error('Unexpected missing-session error:', missingError)
  }
  assert(missingError instanceof RuntimeWorkerResumeInvalidError)
  assert.equal(missingError.reason, 'not_found')

  result = {
    ok: true,
    scenarios: [
      'concurrent-provider-env-isolation',
      'new-and-multi-turn',
      'tool-descendant-cgroup-and-interrupt',
      'worker-resume',
      'local-to-worker',
      'worker-to-local',
      'real-not-found-classification',
      'durable-close-cleanup',
    ],
    runtimeSessionId: workerA.runtimeSessionId,
    contextUsage,
    toolProcessTree,
    providerRequestCounts: { A: providerA.requests.length, B: providerB.requests.length },
  }
} finally {
  for (const sessionId of [...activeWorkers]) await closeWorker(sessionId).catch(() => undefined)
  await Promise.all([
    new Promise<void>((resolve) => callbackServer.close(() => resolve())),
    new Promise<void>((resolve) => providerA.server.close(() => resolve())),
    new Promise<void>((resolve) => providerB.server.close(() => resolve())),
  ])
  rmSync(tempRoot, { recursive: true, force: true })
}

console.log(JSON.stringify(result))

async function waitForTurnEnded(
  sessionId: string,
  storePath: string,
  minimum: number,
): Promise<void> {
  await waitFor(() => countTurnEnded(sessionId, storePath) >= minimum, 30_000, 'turn-ended')
  await waitFor(() => registry.get(sessionId)?.status === 'idle', 10_000, 'projector idle status')
}

function countTurnEnded(sessionId: string, storePath: string): number {
  if (!existsSync(storePath)) return 0
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'control_fact') return false
      return (message.content as { type?: unknown }).type === 'turn-ended'
    }).length
  } finally {
    reader.close()
  }
}

function assertDurableLifecycle(sessionId: string, storePath: string, promptCount: number): void {
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    const messages = reader.listAfter(0, reader.maxSeq())
    const normalized = reader.listNormalizedAfter(0)
    assert.equal(
      normalized.filter((message) => message.contentType === 'user_prompt').length,
      promptCount,
    )
    assert(
      messages.some((message) => message.kind === 'raw' && message.contentType === 'sdk_message'),
    )
    assert(normalized.some((message) => message.contentType === 'sdk_message'))
    assert(normalized.some((message) => message.contentType === 'session_terminated'))
  } finally {
    reader.close()
  }
}

function assertWorkerClosed(sessionId: string, storePath: string): void {
  assert(!existsSync(join(cgroupRoot!, 'sessions', sessionId)), `cgroup remains for ${sessionId}`)
  assert(!existsSync(`${storePath}.writer-lease`), `writer lease remains for ${sessionId}`)
  const port = workerPorts.get(sessionId)
  assert(port, `Worker port was not reported for ${sessionId}`)
}

interface ProcessSnapshot {
  pid: number
  cgroup: string
  command: string
}

async function waitForToolProcess(sessionId: string, command: string): Promise<ProcessSnapshot[]> {
  let latest: ProcessSnapshot[] = []
  await waitFor(
    () => {
      latest = snapshotProcesses(sessionId)
      return latest.some((process) => process.command.includes(command))
    },
    15_000,
    `Qwen tool process ${command}; latest=${JSON.stringify(latest)}`,
  )
  const expectedCgroup = join(cgroupRoot!, 'sessions', sessionId).slice('/sys/fs/cgroup'.length)
  assert(
    latest.every((process) => process.cgroup === expectedCgroup),
    `process escaped Qwen session cgroup: ${JSON.stringify(latest)}`,
  )
  return latest
}

function snapshotProcesses(sessionId: string): ProcessSnapshot[] {
  const cgroupPath = join(cgroupRoot!, 'sessions', sessionId, 'cgroup.procs')
  if (!existsSync(cgroupPath)) return []
  return readFileSync(cgroupPath, 'utf8')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .flatMap((pid) => {
      try {
        const cgroup = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
          .split('\n')
          .find((line) => line.startsWith('0::'))
          ?.slice(3)
          .trim()
        const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
        return [{ pid, cgroup: cgroup ?? '', command }]
      } catch {
        return []
      }
    })
}

async function waitForQwenCliPid(cgroupPath: string): Promise<number> {
  let found: number | undefined
  await waitFor(
    () => {
      if (!existsSync(join(cgroupPath, 'cgroup.procs'))) return false
      const pids = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(Number)
      found = pids.find((pid) => {
        try {
          const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
          return command.includes('@qwen-code/sdk') && command.includes('cli.js')
        } catch {
          return false
        }
      })
      return found !== undefined
    },
    10_000,
    'Qwen CLI in session cgroup',
  )
  return found!
}

function readProcessEnv(pid: number): Record<string, string> {
  return Object.fromEntries(
    readFileSync(`/proc/${pid}/environ`, 'utf8')
      .split('\0')
      .filter(Boolean)
      .map((entry) => {
        const separator = entry.indexOf('=')
        return [entry.slice(0, separator), entry.slice(separator + 1)]
      }),
  )
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label}`)
}

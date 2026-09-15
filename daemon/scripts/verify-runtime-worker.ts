import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertManagedRuntimeType } from '../src/runtime/managed-runtime-manifest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON_ROOT = join(__dirname, '..')

// 与 production acceptance 一致，从本地受忽略的凭证文件加载；显式环境优先。
const envAcceptancePath = join(DAEMON_ROOT, '.env.acceptance')
if (existsSync(envAcceptancePath)) {
  for (const line of readFileSync(envAcceptancePath, 'utf-8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
assert(cgroupRoot.startsWith('/sys/fs/cgroup/'), 'cgroup root must be below /sys/fs/cgroup')
const runtimeType = process.env.RUNTIME_WORKER_VERIFY_RUNTIME ?? 'pi'
const opencodeGitRemote = process.env.RUNTIME_WORKER_VERIFY_OPENCODE_GIT_REMOTE?.trim()
assertManagedRuntimeType(runtimeType)
const modelApi =
  runtimeType === 'deepseekharness'
    ? (process.env.RUNTIME_WORKER_VERIFY_MODEL_API ?? 'openai.chat')
    : undefined
assert(
  modelApi === undefined ||
    modelApi === 'anthropic.messages' ||
    modelApi === 'openai.chat' ||
    modelApi === 'openai.responses',
  'RUNTIME_WORKER_VERIFY_MODEL_API must be a supported Model API',
)
if (runtimeType === 'codex' || modelApi === 'openai.responses') {
  if (process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY && !process.env.OPENAI_API_KEY) {
    assert(
      process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL,
      'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL is required',
    )
    assert(
      process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL,
      'ACCEPTANCE_OPENAI_RESPONSE_MODEL is required',
    )
    process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY
    process.env.OPENAI_BASE_URL = process.env.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL
    process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_RESPONSE_MODEL
  }
} else if (
  modelApi !== 'anthropic.messages' &&
  process.env.ACCEPTANCE_OPENAI_API_KEY &&
  !process.env.OPENAI_API_KEY
) {
  assert(process.env.ACCEPTANCE_OPENAI_BASE_URL, 'ACCEPTANCE_OPENAI_BASE_URL is required')
  assert(process.env.ACCEPTANCE_OPENAI_MODEL, 'ACCEPTANCE_OPENAI_MODEL is required')
  process.env.OPENAI_API_KEY = process.env.ACCEPTANCE_OPENAI_API_KEY
  process.env.OPENAI_BASE_URL = process.env.ACCEPTANCE_OPENAI_BASE_URL
  process.env.OPENAI_MODEL = process.env.ACCEPTANCE_OPENAI_MODEL
}
if (process.env.ACCEPTANCE_ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  assert(process.env.ACCEPTANCE_ANTHROPIC_BASE_URL, 'ACCEPTANCE_ANTHROPIC_BASE_URL is required')
  assert(process.env.ACCEPTANCE_ANTHROPIC_MODEL, 'ACCEPTANCE_ANTHROPIC_MODEL is required')
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.ACCEPTANCE_ANTHROPIC_API_KEY
  process.env.ANTHROPIC_BASE_URL = process.env.ACCEPTANCE_ANTHROPIC_BASE_URL
  process.env.ANTHROPIC_MODEL = process.env.ACCEPTANCE_ANTHROPIC_MODEL
}
const verifyGooseCrash = process.env.RUNTIME_WORKER_VERIFY_GOOSE_CRASH === '1'
const verifyReadyFailure = process.env.RUNTIME_WORKER_VERIFY_READY_FAILURE === '1'
const verifyPostStartFailure = process.env.RUNTIME_WORKER_VERIFY_POST_START_FAILURE === '1'

// Goose creates ACP sessions and applies the system prompt locally; the child
// crash verifier intentionally never prompts a model, so a sentinel provider
// envelope is sufficient on hosts without acceptance credentials.
if (
  runtimeType === 'goose' &&
  (verifyGooseCrash || verifyReadyFailure) &&
  !process.env.OPENAI_API_KEY
) {
  process.env.OPENAI_API_KEY = 'goose-worker-verifier-no-model-call'
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9'
  process.env.OPENAI_MODEL = 'gpt-4o-mini[128k]'
}

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
const usesOpenAi =
  new Set(['codex', 'opencode', 'codebuddy', 'mimocode', 'kimicode', 'pi']).has(runtimeType) ||
  modelApi === 'openai.chat' ||
  modelApi === 'openai.responses'
if (usesOpenAi) {
  for (const key of Object.keys(providerEnv)) {
    if (key.startsWith('ANTHROPIC_')) delete providerEnv[key]
  }
} else {
  for (const key of Object.keys(providerEnv)) {
    if (key.startsWith('OPENAI_')) delete providerEnv[key]
  }
}
if (runtimeType === 'opencode' || runtimeType === 'mimocode') {
  providerEnv.OPENCODE_PROVIDER_ID = process.env.OPENCODE_PROVIDER_ID ?? 'acceptance-provider'
}
assert(
  runtimeType === 'codebuddy' ||
    runtimeType === 'claude' ||
    providerEnv.OPENAI_API_KEY ||
    providerEnv.ANTHROPIC_AUTH_TOKEN,
  'OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN is required unless the runtime supports builtin login',
)

const tempRoot = mkdtempSync(join(tmpdir(), 'runtime-worker-'))
process.env.BEECODEAI_DIR = tempRoot
const sessionId = 800_000 + (process.pid % 100_000)
const taskId = 900_000 + (process.pid % 100_000)
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })
if (runtimeType === 'opencode' && opencodeGitRemote) {
  execFileSync('git', ['init', '--quiet'], { cwd: workdir })
  execFileSync(
    'git',
    [
      '-c',
      'user.name=BeeCodeAI Verifier',
      '-c',
      'user.email=verifier@localhost',
      'commit',
      '--allow-empty',
      '--quiet',
      '-m',
      'initial',
    ],
    { cwd: workdir },
  )
  execFileSync('git', ['remote', 'add', 'origin', opencodeGitRemote], { cwd: workdir })
}
if (runtimeType === 'claude') {
  writeFileSync(
    join(workdir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        beecode_verifier: {
          command: process.execPath,
          args: [join(DAEMON_ROOT, 'scripts', 'fixtures', 'claude-mcp-server.mjs')],
        },
      },
    }),
  )
}

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { safeSessionId },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/resources/utils'),
])

const pauseBootstrapConfig = (runtimeType === 'goose' && verifyGooseCrash) || verifyReadyFailure
let releaseBootstrapGate!: () => void
let bootstrapGateReleased = false
const bootstrapGate = new Promise<void>((resolve) => {
  releaseBootstrapGate = () => {
    if (bootstrapGateReleased) return
    bootstrapGateReleased = true
    resolve()
  }
})
let workerPort: number | undefined
const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: number
      workerInstanceId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!, body.workerInstanceId)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      workerPort = body.port
      if (pauseBootstrapConfig) await bootstrapGate
      const config = await runtimeWorkerRegistry.bootstrap(
        body.sessionId,
        body.port!,
        body.workerInstanceId,
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(config))
      return
    } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
        body.workerInstanceId,
      )
    } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(
        body.sessionId,
        body.committedThrough!,
        body.workerInstanceId,
      )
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
const callbackPort = (callbackServer.address() as AddressInfo).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard(cgroupRoot)
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])
const scope = await guard.createScope(sessionId)
assert.equal(guard.fallbackReason, 'cgroup-ready', `cgroup unavailable: ${guard.fallbackReason}`)
const cgroupPath = join(cgroupRoot, 'sessions', safeSessionId(sessionId))

let messageStorePath: string | undefined
let preStartTree: Array<{ pid: number; cgroup: string; command: string }> = []
let workerPromise: Promise<Awaited<ReturnType<typeof createRuntimeWorkerSession>>> | undefined
let worker: Awaited<ReturnType<typeof createRuntimeWorkerSession>> | undefined
let workerStarted = false
let workerClosed = false
try {
  workerPromise = createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId: 700_000 + (process.pid % 100_000),
    serverUrl: `http://127.0.0.1:${callbackPort}`,
    workdir,
    context: undefined,
    providerEnv,
    modelApi,
    modelProviderId:
      runtimeType === 'codex'
        ? 700_001
        : runtimeType === 'opencode' || runtimeType === 'mimocode'
          ? 700_002
          : undefined,
    runtimeSessionId: undefined,
    onScopeCleanup: (id) => guard.unregisterScope(id),
    runtimeType,
  })
  if (pauseBootstrapConfig) {
    await waitFor(
      () => workerPort !== undefined,
      10_000,
      'Worker bootstrap callback before config release',
    )
    preStartTree = (await waitForPids(cgroupPath, 1, 10_000)).map((pid) => ({
      pid,
      cgroup: readCgroup(pid),
      command: readCommand(pid),
    }))
    assert(
      preStartTree.some(({ command }) => command.includes('worker-entry')),
      `Worker root missing before bootstrap config release: ${JSON.stringify(preStartTree)}`,
    )
    assert(
      preStartTree.every(({ command }) => !command.includes('goose acp')),
      `Goose ACP existed before bootstrap config release: ${JSON.stringify(preStartTree)}`,
    )
    if (verifyReadyFailure) {
      // Inject assertion failure: throw after Worker is attached but before bootstrap config release
      releaseBootstrapGate()
      throw new Error('INJECTED_READY_GATE_ASSERTION_FAILURE')
    }
    releaseBootstrapGate()
  }
  worker = await workerPromise
  workerStarted = true
  messageStorePath = worker.messageStorePath
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId: `${runtimeType}-worker-verifier`,
    runtimeType,
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()
  if (verifyPostStartFailure) {
    // Match a Worker terminal path: registry cleanup can release the handle before
    // an unrelated verifier assertion unwinds to finally.
    registry.failWorkerSession(sessionId, new Error('INJECTED_POST_START_WORKER_FAILURE'))
    throw new Error('INJECTED_POST_START_ASSERTION_FAILURE')
  }

  const idleMinimumPids = runtimeType === 'mimocode' ? 3 : runtimeType === 'codebuddy' ? 1 : 2
  const idlePids = await waitForPids(cgroupPath, idleMinimumPids, 10_000)
  if (runtimeType === 'goose' && verifyGooseCrash) {
    const processTree = idlePids.map((pid) => ({
      pid,
      cgroup: readCgroup(pid),
      command: readCommand(pid),
    }))
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(
      processTree.every((process) => process.cgroup === expectedCgroup),
      `process escaped session cgroup: ${JSON.stringify(processTree)}`,
    )
    const goosePid = processTree.find(
      ({ command }) => command.includes('goose') && command.includes('acp'),
    )?.pid
    assert(goosePid, `Goose ACP child PID not found: ${JSON.stringify(processTree)}`)
    console.log(`SIGKILL Goose ACP child pid=${goosePid}`)
    process.kill(goosePid, 'SIGKILL')

    await waitFor(() => registry.get(sessionId) === undefined, 30_000, 'Goose crash cleanup')
    assert(!existsSync(cgroupPath), `session cgroup remains after Goose SIGKILL: ${cgroupPath}`)
    assert(!existsSync(`${messageStorePath}.writer-lease`), 'Worker writer lease remains')
    assert(workerPort, 'Worker did not report a control port')
    await waitFor(asyncPortClosed(workerPort), 10_000, 'Worker control port close')
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const messages = reader.listAfter(0, reader.maxSeq())
    const normalizedTypes = reader.listNormalizedAfter(0).map((message) => message.contentType)
    reader.close()
    assert(
      normalizedTypes.includes('session_terminated'),
      `Goose SIGKILL did not persist dead terminal: ${JSON.stringify(normalizedTypes)}`,
    )
    const rawProcessDied = messages.some(
      (message) =>
        message.kind === 'raw' &&
        message.contentType === 'error' &&
        JSON.stringify(message.content).includes('process_died'),
    )
    const deadControlFact = messages.some(
      (message) =>
        message.kind === 'raw' &&
        message.contentType === 'control_fact' &&
        JSON.stringify(message.content).includes('"SessionTerminated"') &&
        JSON.stringify(message.content).includes('"dead"'),
    )
    assert(rawProcessDied, 'Goose SIGKILL did not persist raw process_died output')
    assert(deadControlFact, 'Goose SIGKILL did not persist dead control fact')
    console.log(
      JSON.stringify({
        ok: true,
        runtimeType,
        scenario: 'goose-acp-child-sigkill',
        goosePid,
        preStartTree,
        processTree,
        normalizedTypes,
        rawProcessDied,
        deadControlFact,
      }),
    )
  } else {
    const promptResult = await worker.handle.prompt({
      text:
        runtimeType === 'claude'
          ? 'Use the mcp__beecode_verifier__managed_sleep tool now with seconds=10. Do not answer before running it.'
          : 'Use the bash tool now to run exactly: sleep 10. Do not answer before running it.',
    })
    assert(
      promptResult.disposition === 'started-turn' || promptResult.disposition === 'steered-turn',
      `${runtimeType} rejected verification prompt: ${JSON.stringify(promptResult)}`,
    )
    let processTree: ProcessSnapshot[]
    try {
      processTree = await waitForToolProcess(
        cgroupPath,
        runtimeType === 'mimocode' ? 4 : 3,
        'sleep 10',
        30_000,
      )
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; durable messages: ${readDurableMessages(
          sessionId,
          messageStorePath,
        )}`,
        { cause: error },
      )
    }
    const expectedCgroup = cgroupPath.slice('/sys/fs/cgroup'.length)
    assert(
      processTree.every((process) => process.cgroup === expectedCgroup),
      `process escaped session cgroup: ${JSON.stringify(processTree)}`,
    )
    if (runtimeType === 'opencode') {
      const toolProcess = processTree.find(({ command }) => command.includes('sleep 10'))
      assert(toolProcess, `OpenCode tool process missing: ${JSON.stringify(processTree)}`)
      assert.equal(
        realpathSync(`/proc/${toolProcess.pid}/cwd`),
        realpathSync(workdir),
        'OpenCode tool process escaped its Session workdir',
      )
    }
    const stats = await scope.stats()
    if (runtimeType === 'claude') {
      assert(
        processTree.some(({ command }) => command.includes('claude-mcp-server.mjs')),
        `Claude MCP server missing from cgroup process tree: ${JSON.stringify(processTree)}`,
      )
    }
    if (runtimeType === 'opencode') {
      const busyStartedAt = Date.now()
      const busyResult = await worker.handle.prompt({
        text: 'After the active sleep finishes, reply with the single token OPENCODE_BUSY_OK.',
      })
      assert.equal(
        busyResult.disposition,
        'steered-turn',
        `OpenCode did not accept busy input immediately: ${JSON.stringify(busyResult)}`,
      )
      assert(
        Date.now() - busyStartedAt < 2_000,
        'OpenCode busy input was not admitted before the active turn completed',
      )
      await waitFor(
        () => storedOpenCodeAssistantContains(sessionId, messageStorePath, 'OPENCODE_BUSY_OK'),
        90_000,
        'OpenCode busy input completion',
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 1,
        30_000,
        'OpenCode busy turn terminal',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'OpenCode projector idle after busy input',
      )

      const interruptResult = await worker.handle.prompt({
        text: 'Use the bash tool now to run exactly: sleep 30. Do not answer before running it.',
      })
      assert.equal(
        interruptResult.disposition,
        'started-turn',
        `OpenCode did not start the interrupt turn: ${JSON.stringify(interruptResult)}`,
      )
      await waitForToolProcess(cgroupPath, 3, 'sleep 30', 30_000)
      await worker.handle.interrupt()
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 2,
        30_000,
        'OpenCode interrupted turn fact',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'OpenCode projector idle after interrupt',
      )

      const recoveryResult = await worker.handle.prompt({
        text: 'Reply with the single token OPENCODE_RECOVERY_OK.',
      })
      assert.equal(
        recoveryResult.disposition,
        'started-turn',
        `OpenCode did not start after interrupt: ${JSON.stringify(recoveryResult)}`,
      )
      await waitFor(
        () => storedOpenCodeAssistantContains(sessionId, messageStorePath, 'OPENCODE_RECOVERY_OK'),
        90_000,
        'OpenCode post-interrupt completion',
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 3,
        10_000,
        'OpenCode post-interrupt turn fact',
      )
    } else if (runtimeType === 'mimocode') {
      const midTurnResult = await worker.handle.prompt({
        text: 'MiMo mid-turn input: after the active tool is interrupted, reply with MIDTURN_OK.',
      })
      assert(
        midTurnResult.disposition === 'started-turn' ||
          midTurnResult.disposition === 'steered-turn',
        `MiMo rejected mid-turn input: ${JSON.stringify(midTurnResult)}`,
      )
      await worker.handle.interrupt()
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 2,
        60_000,
        'MiMo interrupted turn and queued mid-turn input completion',
      )

      const subsequentResult = await worker.handle.prompt({
        text: 'Reply with the single token MULTITURN_OK.',
      })
      assert(
        subsequentResult.disposition === 'started-turn' ||
          subsequentResult.disposition === 'steered-turn',
        `MiMo rejected subsequent turn: ${JSON.stringify(
          subsequentResult,
        )}; durable messages: ${readDurableMessages(sessionId, messageStorePath)}`,
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 3,
        60_000,
        'MiMo subsequent turn completion',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'MiMo projector idle status',
      )
    } else if (runtimeType === 'claude') {
      await worker.handle.interrupt()
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 1,
        30_000,
        'Claude interrupted turn fact',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'Claude projector idle after interrupt',
      )
      const recoveryResult = await worker.handle.prompt({
        text: 'Reply with the single token CLAUDE_MIDTURN_OK.',
      })
      assert.equal(
        recoveryResult.disposition,
        'started-turn',
        `Claude did not start a new Query after interrupt: ${JSON.stringify(recoveryResult)}`,
      )
      await waitFor(
        () => storedClaudeAssistantContains(sessionId, messageStorePath, 'CLAUDE_MIDTURN_OK'),
        60_000,
        'Claude post-interrupt turn completion',
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 2,
        10_000,
        'Claude post-interrupt turn fact',
      )

      const contextUsage = await worker.handle.getContextUsage()
      assert.equal(
        contextUsage.status,
        'available',
        `Claude context usage must be available: ${JSON.stringify(contextUsage)}`,
      )

      const subsequentResult = await worker.handle.prompt({
        text: 'Use the Agent tool with a general-purpose subagent. Ask it to use Bash to print CLAUDE_MULTITURN_OK, then reply with that single token.',
      })
      assert.equal(
        subsequentResult.disposition,
        'started-turn',
        `Claude did not start the subsequent turn: ${JSON.stringify(subsequentResult)}`,
      )
      await waitFor(
        () => storedClaudeAssistantContains(sessionId, messageStorePath, 'CLAUDE_MULTITURN_OK'),
        60_000,
        'Claude subsequent turn completion',
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath) >= 3,
        10_000,
        'Claude subsequent turn fact',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'Claude projector idle status',
      )
    } else if (runtimeType === 'codex') {
      const midTurnResult = await worker.handle.prompt({
        text: 'Codex mid-turn input: after interruption, continue with the next instruction.',
      })
      assert.equal(
        midTurnResult.disposition,
        'steered-turn',
        `Codex did not accept the active-turn steer: ${JSON.stringify(midTurnResult)}`,
      )
      await worker.handle.interrupt()
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath!) >= 1,
        30_000,
        'Codex interrupted turn fact',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'Codex projector idle after interrupt',
      )

      const subsequentResult = await worker.handle.prompt({
        text: [
          'Use the bash tool exactly three separate times, sequentially.',
          'First run: printf CODEX_CHECKPOINT_ONE.',
          'Second run: printf CODEX_CHECKPOINT_TWO.',
          'Third run: printf CODEX_CHECKPOINT_THREE.',
          'After all three tool calls finish, reply with the single token CODEX_MULTITURN_OK.',
        ].join(' '),
      })
      assert.equal(
        subsequentResult.disposition,
        'started-turn',
        `Codex did not start the subsequent turn: ${JSON.stringify(subsequentResult)}`,
      )
      await waitFor(
        () => storedCodexAssistantContains(sessionId, messageStorePath!, 'CODEX_MULTITURN_OK'),
        60_000,
        'Codex subsequent turn completion',
      )
      await waitFor(
        () => countTurnEndedFacts(sessionId, messageStorePath!) >= 2,
        60_000,
        'Codex interrupted and completed turn facts',
      )
      await waitFor(
        () => registry.get(sessionId)?.status === 'idle',
        10_000,
        'Codex projector idle after subsequent turn',
      )
      const checkpointCompletions = countCodexCheckpointCompletions(sessionId, messageStorePath)
      const turnCompletionsBeforeClose = countCodexRawMethod(
        sessionId,
        messageStorePath,
        'turn/completed',
      )
      assert.equal(
        checkpointCompletions,
        3,
        `Codex did not retain all three completed checkpoint commands: ${readDurableMessages(sessionId, messageStorePath)}`,
      )
      assert.equal(
        turnCompletionsBeforeClose,
        2,
        'Codex emitted more than one turn terminal for the three checkpoint tool calls',
      )

      const contextUsage = await worker.handle.getContextUsage()
      assert.equal(
        contextUsage.status,
        'available',
        `Codex context usage must be available after a completed turn: ${JSON.stringify(contextUsage)}`,
      )

      const activeCloseResult = await worker.handle.prompt({
        text: 'Use the bash tool now to run exactly: sleep 30. Do not answer before running it.',
      })
      assert.equal(
        activeCloseResult.disposition,
        'started-turn',
        `Codex did not start the active-close turn: ${JSON.stringify(activeCloseResult)}`,
      )
      await waitForToolProcess(cgroupPath, 3, 'sleep 30', 30_000)
    } else {
      await worker.handle.interrupt()
    }
    await registry.close(sessionId)
    workerClosed = true

    await waitFor(() => !existsSync(cgroupPath), 10_000, 'session cgroup cleanup')
    await waitFor(
      () => !existsSync(`${messageStorePath}.writer-lease`),
      10_000,
      'Worker writer lease cleanup',
    )
    assert(!existsSync(cgroupPath), `session cgroup remains after close: ${cgroupPath}`)
    assert(
      !existsSync(`${messageStorePath}.writer-lease`),
      'Worker writer lease remains after close',
    )
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    const maxSeq = reader.maxSeq()
    const messages = reader.listAfter(0, maxSeq)
    const normalizedTypes = reader.listNormalizedAfter(0).map((message) => message.contentType)
    reader.close()
    assert(maxSeq > 0, 'Worker wrote no durable messages')
    assert(normalizedTypes.includes('user_prompt'), 'Worker did not persist the user prompt')
    assert(normalizedTypes.includes('session_terminated'), 'Worker did not persist final terminal')
    if (runtimeType === 'opencode') {
      assert.equal(
        normalizedTypes.filter((contentType) => contentType === 'user_prompt').length,
        4,
        'OpenCode did not persist the initial, busy, interrupted, and recovery inputs',
      )
      if (opencodeGitRemote) {
        assert(existsSync(join(workdir, '.git')), 'OpenCode verifier Git checkout disappeared')
      } else {
        assert(
          !existsSync(join(workdir, '.git')),
          'OpenCode modified the ordinary directory with Git metadata',
        )
      }
    }
    if (runtimeType === 'mimocode' || runtimeType === 'claude') {
      assert.equal(
        normalizedTypes.filter((contentType) => contentType === 'user_prompt').length,
        3,
        `${runtimeType} did not persist all initial, mid-turn, and subsequent user inputs`,
      )
    }
    if (runtimeType === 'codex') {
      assert.equal(
        normalizedTypes.filter((contentType) => contentType === 'user_prompt').length,
        4,
        'Codex did not persist the initial, steered, subsequent, and active-close user inputs',
      )
      assert(
        messages.some(
          (message) =>
            message.kind === 'raw' &&
            message.contentType === 'control_fact' &&
            JSON.stringify(message.content).includes('"SessionTerminated"') &&
            JSON.stringify(message.content).includes('"closed"'),
        ),
        'Codex active close did not persist the final closed terminal',
      )
    }
    if (runtimeType === 'mimocode') {
      assert(
        messages.some(
          (message) => message.kind === 'raw' && message.contentType === 'durable_event',
        ),
        'MiMo did not retain raw V1 events',
      )
    }
    if (runtimeType === 'claude') {
      assert(
        JSON.stringify(messages).includes('"name":"Agent"'),
        'Claude did not retain the Agent subagent tool call',
      )
    }

    console.log(
      JSON.stringify({
        ok: true,
        runtimeType,
        sessionId,
        runtimeSessionId: worker.handle.runtimeSessionId,
        opencodeGitCheckout: runtimeType === 'opencode' ? Boolean(opencodeGitRemote) : undefined,
        idlePids,
        processTree,
        stats: {
          memoryPeak: stats.memoryPeak,
          cpuUsageUsec: stats.cpuUsageUsec,
          pidsCurrent: stats.pidsCurrent,
        },
        maxSeq,
        normalizedTypes,
      }),
    )
  }
} catch (err) {
  const isInjectedFailure =
    err instanceof Error &&
    (err.message === 'INJECTED_READY_GATE_ASSERTION_FAILURE' ||
      err.message === 'INJECTED_POST_START_ASSERTION_FAILURE')
  if (isInjectedFailure) {
    console.log('Caught injected verifier assertion failure, verifying cleanup...')
    process.exitCode = 1
  }
  if (!isInjectedFailure) throw err
} finally {
  // A failed pre-start assertion must not strand the ready HTTP handler.
  releaseBootstrapGate()
  if (!workerStarted && workerPromise) {
    let factoryError: unknown
    const pendingWorker = await workerPromise.catch((err) => {
      factoryError = err
      return undefined
    })
    if (pendingWorker) {
      if (!messageStorePath) messageStorePath = pendingWorker.messageStorePath
      await pendingWorker.abort()
    }
    // Propagate factory error so verifier fails non-zero
    if (factoryError && verifyReadyFailure) {
      const msg = factoryError instanceof Error ? factoryError.message : String(factoryError)
      console.error(`Factory error during ready-failure verification: ${msg}`)
      process.exitCode = 1
    }
  }
  if (registry.get(sessionId)) {
    try {
      await registry.close(sessionId)
      workerClosed = true
    } catch (error) {
      console.error('Verifier cleanup failed:', error)
      process.exitCode = 1
    }
  }
  if (workerStarted && worker && !workerClosed) {
    try {
      await worker.abort()
      workerClosed = true
    } catch (error) {
      console.error('Verifier Worker abort failed:', error)
      process.exitCode = 1
    }
  }
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))

  // Post-finally verification for ready failure mode
  if (verifyReadyFailure || verifyPostStartFailure) {
    let readyFailureOk = true
    const errors: string[] = []
    if (!workerPort) {
      readyFailureOk = false
      errors.push('Worker did not report a control port')
    }
    if (!messageStorePath) {
      readyFailureOk = false
      errors.push('messageStorePath not captured')
    }
    let portClosed = true
    if (workerPort) {
      try {
        await fetch(`http://127.0.0.1:${workerPort}/api/worker/input`, { method: 'POST' })
        portClosed = false
      } catch {
        portClosed = true
      }
    } else {
      portClosed = false
    }
    if (!portClosed) {
      readyFailureOk = false
      errors.push(`Worker port ${workerPort} not closed`)
    }
    const cgroupCleaned = !existsSync(cgroupPath)
    if (!cgroupCleaned) {
      readyFailureOk = false
      errors.push(`cgroup remains: ${cgroupPath}`)
    }
    const leaseCleaned = messageStorePath ? !existsSync(`${messageStorePath}.writer-lease`) : false
    if (!leaseCleaned) {
      readyFailureOk = false
      errors.push('Writer lease remains')
    }
    assert(workerPort, 'Worker did not report a control port before failure')
    assert(messageStorePath, 'messageStorePath was not captured from worker factory')
    assert(portClosed, 'Worker port not closed after ready failure')
    assert(cgroupCleaned, 'Session cgroup not cleaned after ready failure')
    assert(leaseCleaned, 'Writer lease not cleaned after ready failure')
    console.log(
      JSON.stringify({
        ok: readyFailureOk,
        scenario: verifyPostStartFailure
          ? 'post-start-assertion-failure'
          : 'ready-gate-assertion-failure',
        preStartTree,
        portClosed,
        cgroupCleaned,
        leaseCleaned,
        messageStorePath,
        workerPort,
        errors: errors.length > 0 ? errors : undefined,
      }),
    )
  }

  rmSync(tempRoot, { recursive: true, force: true })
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
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms`)
}

async function waitForPids(path: string, minimum: number, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pids = readFileSync(join(path, 'cgroup.procs'), 'utf8')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
    if (pids.length >= minimum) return pids
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${minimum} processes in ${path}`)
}

interface ProcessSnapshot {
  pid: number
  cgroup: string
  command: string
}

async function waitForToolProcess(
  path: string,
  minimum: number,
  commandNeedle: string,
  timeoutMs: number,
): Promise<ProcessSnapshot[]> {
  let latest: ProcessSnapshot[] = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    latest = snapshotProcesses(path)
    if (latest.length >= minimum && latest.some(({ command }) => command.includes(commandNeedle))) {
      return latest
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(
    `timed out waiting for ${commandNeedle} tool process in ${path}; latest process tree: ${JSON.stringify(latest)} after ${timeoutMs}ms`,
  )
}

function snapshotProcesses(path: string): ProcessSnapshot[] {
  if (!existsSync(join(path, 'cgroup.procs'))) return []
  return readFileSync(join(path, 'cgroup.procs'), 'utf8')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .flatMap((pid) => {
      try {
        return [{ pid, cgroup: readCgroup(pid), command: readCommand(pid) }]
      } catch {
        return []
      }
    })
}

function readDurableMessages(sessionId: string, storePath: string): string {
  if (!existsSync(storePath)) return 'message store not created'
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return JSON.stringify(reader.listAfter(0, reader.maxSeq()))
  } finally {
    reader.close()
  }
}

function countTurnEndedFacts(sessionId: string, storePath: string): number {
  if (!existsSync(storePath)) return 0
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'control_fact') return false
      const content = message.content as { type?: unknown }
      return content?.type === 'TurnEnded'
    }).length
  } finally {
    reader.close()
  }
}

function countCodexRawMethod(sessionId: string, storePath: string, method: string): number {
  if (!existsSync(storePath)) return 0
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).filter((message) => {
      if (message.kind !== 'raw') return false
      const content = message.content as { method?: unknown }
      return content?.method === method
    }).length
  } finally {
    reader.close()
  }
}

function countCodexCheckpointCompletions(sessionId: string, storePath: string): number {
  if (!existsSync(storePath)) return 0
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).filter((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'thread_item') return false
      const content = message.content as {
        method?: unknown
        params?: { item?: { type?: unknown; command?: unknown } }
      }
      return (
        content?.method === 'item/completed' &&
        content.params?.item?.type === 'commandExecution' &&
        typeof content.params.item.command === 'string' &&
        content.params.item.command.includes('CODEX_CHECKPOINT_')
      )
    }).length
  } finally {
    reader.close()
  }
}

function storedClaudeAssistantContains(
  sessionId: string,
  storePath: string,
  text: string,
): boolean {
  if (!existsSync(storePath)) return false
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).some((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'sdk_message') return false
      const content = message.content as { type?: unknown }
      return content?.type === 'assistant' && JSON.stringify(content).includes(text)
    })
  } finally {
    reader.close()
  }
}

function storedOpenCodeAssistantContains(
  sessionId: string,
  storePath: string,
  text: string,
): boolean {
  if (!existsSync(storePath)) return false
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).some((message) => {
      return (
        message.kind === 'raw' &&
        message.contentType === 'durable_event' &&
        JSON.stringify(message.content).includes(text)
      )
    })
  } finally {
    reader.close()
  }
}

function storedCodexAssistantContains(sessionId: string, storePath: string, text: string): boolean {
  if (!existsSync(storePath)) return false
  const reader = new SessionMessageReader(sessionId, storePath)
  try {
    return reader.listAfter(0, reader.maxSeq()).some((message) => {
      if (message.kind !== 'raw' || message.contentType !== 'thread_item') return false
      const content = message.content as {
        method?: unknown
        params?: { item?: { type?: unknown } }
      }
      return (
        content?.method === 'item/completed' &&
        content.params?.item?.type === 'agentMessage' &&
        JSON.stringify(content.params.item).includes(text)
      )
    })
  } finally {
    reader.close()
  }
}

function readCgroup(pid: number): string {
  const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8')
    .split('\n')
    .find((value) => value.startsWith('0::'))
  return line?.slice(3).trim() ?? ''
}

function readCommand(pid: number): string {
  return sanitizeProcessCommand(
    readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(),
  )
}

/** Process snapshots are acceptance evidence; never persist credential-shaped argv values. */
function sanitizeProcessCommand(command: string): string {
  return command
    .replace(
      /("?[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|PASSWORD|SECRET)[A-Z0-9_]*"?\s*[:=]\s*")([^" ]+)(")/gi,
      '$1[REDACTED]$3',
    )
    .replace(/((?:API[_-]?KEY|TOKEN|PASSWORD|SECRET)[A-Z0-9_]*=)([^ ]+)/gi, '$1[REDACTED]')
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

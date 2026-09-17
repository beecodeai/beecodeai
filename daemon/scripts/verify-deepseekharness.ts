import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeepSeekHarnessNotification } from '../src/runtime/deepseekharness/client-connection'
import type { DeepSeekHarnessModelApi } from '../src/runtime/deepseekharness/config'

const modelApi = process.env.RUNTIME_WORKER_VERIFY_MODEL_API as DeepSeekHarnessModelApi | undefined
assert(
  modelApi === 'anthropic.messages' ||
    modelApi === 'openai.chat' ||
    modelApi === 'openai.responses',
  'RUNTIME_WORKER_VERIFY_MODEL_API is required',
)

const providerEnv = resolveAcceptanceProvider(modelApi)
const tempRoot = await mkdtemp(join(tmpdir(), 'beecodeai-dsh-verify-'))
process.env.BEECODEAI_DIR = tempRoot

const [
  { materializeDeepSeekHarnessLaunch, resolveDeepSeekHarnessProvider },
  { createDeepSeekHarnessConnection },
  { terminateDeepSeekHarnessProcess, withDeepSeekHarnessTimeout },
  { resolveDeepSeekHarnessProduct },
] = await Promise.all([
  import('../src/runtime/deepseekharness/config'),
  import('../src/runtime/deepseekharness/client-connection'),
  import('../src/runtime/deepseekharness/process-cleanup'),
  import('../src/runtime/deepseekharness/version'),
])

const product = await resolveDeepSeekHarnessProduct(process.env as Record<string, string>)
assert(product, 'dsh is unavailable')
const dshExecutable = product.executable
const dshNodeExecutable = product.nodeExecutable
const provider = resolveDeepSeekHarnessProvider(modelApi, providerEnv)
const memoryMarker = 'DSH_MEMORY_' + randomUUID()
const systemMarker = 'DSH_SYSTEM_' + randomUUID()
const systemPrompt = [
  'When asked for the system marker, reply exactly ' + systemMarker + '.',
  'Preserve this literal text: {{EXAMPLE}}.',
].join('\n')
const nativeSessionId = randomUUID()

let usageSeen = false
try {
  const first = await openConnection('first', 9101)
  try {
    await first.client.request('session/create', { sessionId: nativeSessionId })
    const tracker = track(first)
    await first.client.request('session/prompt', {
      sessionId: nativeSessionId,
      inputId: 'evt:1',
      text: 'Reply exactly ' + memoryMarker + '. The system marker is only for the next turn.',
      delivery: 'queue',
    })
    await withDeepSeekHarnessTimeout(tracker.turnEnd, 'turn/end', 120_000)
    assert.equal(tracker.stopReason, 'completed')
    usageSeen = usageSeen || tracker.usageSeen
    await first.client.request('shutdown', {})
  } finally {
    await terminateDeepSeekHarnessProcess(first.proc)
  }

  const second = await openConnection('resume', 9102)
  try {
    await second.client.request('session/resume', { sessionId: nativeSessionId })
    const tracker = track(second)
    await second.client.request('session/prompt', {
      sessionId: nativeSessionId,
      inputId: 'evt:2',
      text: 'Reply with the exact token from your previous answer, then the exact system marker, then the literal double-brace token from the system instructions.',
      delivery: 'queue',
    })
    await withDeepSeekHarnessTimeout(tracker.turnEnd, 'turn/end', 120_000)
    assert.equal(tracker.stopReason, 'completed')
    usageSeen = usageSeen || tracker.usageSeen
    assert(tracker.answer.includes(memoryMarker), 'resume did not retain the previous turn')
    assert(tracker.answer.includes(systemMarker), 'system persona was not applied after resume')
    assert(
      tracker.answer.includes('{{EXAMPLE}}'),
      'system persona did not preserve literal double braces',
    )
    await second.client.request('shutdown', {})
  } finally {
    await terminateDeepSeekHarnessProcess(second.proc)
  }

  assert(usageSeen, 'DSH did not publish context usage')
  console.log(
    JSON.stringify({
      runtime: 'deepseekharness',
      modelApi,
      version: product.version,
      create: 'passed',
      resume: 'passed',
      usage: 'passed',
    }),
  )
} finally {
  await rm(tempRoot, { recursive: true, force: true })
}

interface TrackedConnection {
  answer: string
  usageSeen: boolean
  stopReason: string
  turnEnd: Promise<void>
}

interface TrackedEvent {
  type?: unknown
  data?: {
    usage?: unknown
    message?: { content?: Array<{ type?: unknown; text?: unknown }> }
    reason?: { kind?: unknown }
  }
}

function track(connection: {
  client: { onNotification(handler: (n: DeepSeekHarnessNotification) => void): void }
}): TrackedConnection {
  const state: TrackedConnection = {
    answer: '',
    usageSeen: false,
    stopReason: 'unknown',
    turnEnd: Promise.resolve(),
  }
  let resolveTurnEnd: () => void = () => undefined
  state.turnEnd = new Promise<void>((resolve) => {
    resolveTurnEnd = resolve
  })
  connection.client.onNotification((notification) => {
    if (notification.method !== 'session.event') return
    const event = notification.params.event as TrackedEvent | undefined
    if (event === null || typeof event !== 'object') return
    if (event.type === 'assistant/message') {
      if (event.data?.usage !== undefined) state.usageSeen = true
      for (const block of event.data?.message?.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string') state.answer += block.text
      }
    }
    if (event.type === 'turn/end') {
      state.stopReason =
        typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : 'unknown'
      resolveTurnEnd()
    }
  })
  return state
}

async function openConnection(label: string, sessionNumber: number) {
  const launch = await materializeDeepSeekHarnessLaunch({
    taskId: 43174,
    sessionId: sessionNumber,
    workerInstanceId: label,
    workdir: process.cwd(),
    systemPrompt,
    providerEnv,
    modelApi,
  })
  const connection = await createDeepSeekHarnessConnection({
    env: process.env as Record<string, string>,
    workdir: process.cwd(),
    executable: dshExecutable,
    nodeExecutable: dshNodeExecutable,
    patchPath: launch.patchPath,
    apiKey: provider.apiKey,
  })
  return connection
}

function resolveAcceptanceProvider(api: DeepSeekHarnessModelApi): Record<string, string> {
  const mapping =
    api === 'anthropic.messages'
      ? {
          key: 'ACCEPTANCE_ANTHROPIC_API_KEY',
          baseURL: 'ACCEPTANCE_ANTHROPIC_BASE_URL',
          model: 'ACCEPTANCE_ANTHROPIC_MODEL',
          targetKey: 'ANTHROPIC_AUTH_TOKEN',
          targetBaseURL: 'ANTHROPIC_BASE_URL',
          targetModel: 'ANTHROPIC_MODEL',
        }
      : api === 'openai.responses'
        ? {
            key: 'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
            baseURL: 'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL',
            model: 'ACCEPTANCE_OPENAI_RESPONSE_MODEL',
            targetKey: 'OPENAI_API_KEY',
            targetBaseURL: 'OPENAI_BASE_URL',
            targetModel: 'OPENAI_MODEL',
          }
        : {
            key: 'ACCEPTANCE_OPENAI_API_KEY',
            baseURL: 'ACCEPTANCE_OPENAI_BASE_URL',
            model: 'ACCEPTANCE_OPENAI_MODEL',
            targetKey: 'OPENAI_API_KEY',
            targetBaseURL: 'OPENAI_BASE_URL',
            targetModel: 'OPENAI_MODEL',
          }
  const key = process.env[mapping.key]
  const baseURL = process.env[mapping.baseURL]
  const model = process.env[mapping.model]
  assert(key, mapping.key + ' is required')
  assert(baseURL, mapping.baseURL + ' is required')
  assert(model, mapping.model + ' is required')
  return {
    [mapping.targetKey]: key,
    [mapping.targetBaseURL]: baseURL,
    [mapping.targetModel]: model,
  }
}

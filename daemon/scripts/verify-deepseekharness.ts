import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DeepSeekHarnessNotification } from '../src/runtime/deepseekharness/client-connection'
import type { DeepSeekHarnessModelApi } from '../src/runtime/deepseekharness/config'
import { startDeepSeekHarnessMockProvider } from './deepseekharness-verify/assembly-probe'

const modelApi = process.env.RUNTIME_WORKER_VERIFY_MODEL_API as DeepSeekHarnessModelApi | undefined
assert(
  modelApi === 'anthropic.messages' ||
    modelApi === 'openai.chat' ||
    modelApi === 'openai.responses',
  'RUNTIME_WORKER_VERIFY_MODEL_API is required',
)

/**
 * 真实 provider 前面挂一层记录代理：断言看 Runtime 实际发出去的请求，
 * 而不是模型有没有照指令复述。真实模型的措辞波动不该把夜间门禁打红。
 */
const acceptance = resolveAcceptanceProvider(modelApi)
const baseUrlKey = modelApi === 'anthropic.messages' ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL'
const recorder = await startDeepSeekHarnessMockProvider('ok', {
  forwardTo: acceptance[baseUrlKey]!,
})
const providerEnv = { ...acceptance, [baseUrlKey]: recorder.baseUrl }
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

const product = await resolveDeepSeekHarnessProduct()
if (!product) throw new Error('dsh is unavailable')
const launchProduct: NonNullable<typeof product> = product
const provider = resolveDeepSeekHarnessProvider(modelApi, providerEnv)
const memoryMarker = `DSH_MEMORY_${randomUUID()}`
const systemMarker = `DSH_SYSTEM_${randomUUID()}`
const systemPrompt = [
  `Our deployment rule marker is ${systemMarker}.`,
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
      text: `First turn. Remember this code for later: ${memoryMarker}.`,
      delivery: 'queue',
    })
    await withDeepSeekHarnessTimeout(tracker.turnEnd, 'turn/end', 120_000)
    assert.equal(tracker.stopReason, 'completed')
    assert(tracker.answer.trim().length > 0, 'the adapter streamed no assistant text')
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
      text: 'Second turn. Summarize what we have discussed so far in one sentence.',
      delivery: 'queue',
    })
    await withDeepSeekHarnessTimeout(tracker.turnEnd, 'turn/end', 120_000)
    assert.equal(tracker.stopReason, 'completed')
    assert(tracker.answer.trim().length > 0, 'the adapter streamed no assistant text')
    usageSeen = usageSeen || tracker.usageSeen
    await second.client.request('shutdown', {})
  } finally {
    await terminateDeepSeekHarnessProcess(second.proc)
  }

  assertRequests(recorder.requests, { memoryMarker, systemMarker })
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
  await recorder.close()
  await rm(tempRoot, { recursive: true, force: true })
}

/**
 * 断言看 provider 实际收到的请求，不看模型的措辞：
 * - 首轮请求带上了本轮输入与部署规则；
 * - resume 后的请求仍然带着首轮的 user 与 assistant 消息（上下文没丢），
 *   且系统规则仍在（persona 恢复后依然生效）。
 */
function assertRequests(
  requests: Array<Record<string, unknown>>,
  markers: { memoryMarker: string; systemMarker: string },
): void {
  assert(requests.length >= 2, `expected two provider requests, captured ${requests.length}`)
  const [first, ...rest] = requests
  const last = rest[rest.length - 1]
  const firstText = JSON.stringify(first)
  const lastText = JSON.stringify(last)
  assert(firstText.includes(markers.memoryMarker), 'the first turn never reached the provider')
  assert(
    firstText.includes(markers.systemMarker),
    'deployment rules were missing on the first turn',
  )
  assert(firstText.includes('{{EXAMPLE}}'), 'literal {{...}} in the rules was not preserved')
  assert(lastText.includes(markers.memoryMarker), 'resume did not replay the previous turn')
  assert(lastText.includes(markers.systemMarker), 'deployment rules were missing after resume')
  assert(lastText.includes('{{EXAMPLE}}'), 'literal {{...}} was lost after resume')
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
    product: launchProduct,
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
  assert(key, `${mapping.key} is required`)
  assert(baseURL, `${mapping.baseURL} is required`)
  assert(model, `${mapping.model} is required`)
  return {
    [mapping.targetKey]: key,
    [mapping.targetBaseURL]: baseURL,
    [mapping.targetModel]: model,
  }
}

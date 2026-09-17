import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  { terminateDeepSeekHarnessProcess },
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
const memoryMarker = `DSH_MEMORY_${randomUUID()}`
const systemMarker = `DSH_SYSTEM_${randomUUID()}`
const systemPrompt = [
  `When asked for the system marker, reply exactly ${systemMarker}.`,
  'Preserve this literal text: {{EXAMPLE}}.',
].join('\n')

let nativeSessionId: string | undefined
let usageSeen = false
let permissionRequests = 0
try {
  const first = await openConnection('first')
  try {
    const created = await first.connection.conn.newSession({ cwd: process.cwd(), mcpServers: [] })
    nativeSessionId = created.sessionId
    assert(nativeSessionId, 'session/new returned no sessionId')
    first.connection.onUpdate((update) => {
      if (update.sessionUpdate === 'usage_update') usageSeen = true
    })
    const response = await first.connection.conn.prompt({
      sessionId: nativeSessionId,
      prompt: [
        {
          type: 'text',
          text: `Reply exactly ${memoryMarker}. The system marker is only for the next turn.`,
        },
      ],
    })
    assert.equal(response.stopReason, 'end_turn')
    await first.connection.conn.closeSession({ sessionId: nativeSessionId })
  } finally {
    permissionRequests += first.connection.takePermissionFailure() ? 1 : 0
    await terminateDeepSeekHarnessProcess(first.connection.proc)
  }

  const second = await openConnection('resume')
  try {
    await second.connection.conn.resumeSession({
      sessionId: nativeSessionId,
      cwd: process.cwd(),
      mcpServers: [],
    })
    let answer = ''
    second.connection.onUpdate((update) => {
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content as { type?: unknown; text?: unknown } | undefined
        if (content?.type === 'text' && typeof content.text === 'string') answer += content.text
      }
      if (update.sessionUpdate === 'usage_update') usageSeen = true
    })
    const response = await second.connection.conn.prompt({
      sessionId: nativeSessionId,
      prompt: [
        {
          type: 'text',
          text: 'Reply with the exact token from your previous answer, then the exact system marker, then the literal double-brace token from the system instructions.',
        },
      ],
    })
    assert.equal(response.stopReason, 'end_turn')
    assert(answer.includes(memoryMarker), 'resume did not retain the previous turn')
    assert(answer.includes(systemMarker), 'system persona was not applied after resume')
    assert(answer.includes('{{EXAMPLE}}'), 'system persona did not preserve literal double braces')
    await second.connection.conn.closeSession({ sessionId: nativeSessionId })
  } finally {
    permissionRequests += second.connection.takePermissionFailure() ? 1 : 0
    await terminateDeepSeekHarnessProcess(second.connection.proc)
  }

  assert(usageSeen, 'DSH did not publish context usage')
  assert.equal(permissionRequests, 0, 'DSH requested permission')
  console.log(
    JSON.stringify({
      runtime: 'deepseekharness',
      modelApi,
      version: product.version,
      create: 'passed',
      resume: 'passed',
      usage: 'passed',
      permissionRequests,
    }),
  )
} finally {
  await rm(tempRoot, { recursive: true, force: true })
}

async function openConnection(label: string) {
  const launch = await materializeDeepSeekHarnessLaunch({
    taskId: 43174,
    sessionId: label === 'first' ? 9101 : 9102,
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
  return { connection, launch }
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

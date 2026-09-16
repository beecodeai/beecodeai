/**
 * 人工验收环境的自动播种逻辑。
 *
 * 播种三种 Model API Provider 与全部 Runtime Agent，页面打开即可直接选择使用。
 * Provider 值只从验收 env 读取并写入环境私有文件，不进日志或返回值。
 */
import { chmod, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadProviderConfig } from '../verifier/provider-config.mjs'

const acceptanceEnvKeys = Object.freeze([
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_ANTHROPIC_BASE_URL',
  'ACCEPTANCE_ANTHROPIC_MODEL',
  'ACCEPTANCE_OPENAI_API_KEY',
  'ACCEPTANCE_OPENAI_BASE_URL',
  'ACCEPTANCE_OPENAI_MODEL',
  'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
  'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL',
  'ACCEPTANCE_OPENAI_RESPONSE_MODEL',
  'dskey',
  'dsmodel',
])

/** DeepSeek Provider 的 Base URL 键：旧模板只有 dsurl（Anthropic 形态），新模板给出两种显式形态。 */
const deepseekUrlKeys = Object.freeze(['dsurl', 'dsurl_anthropic', 'dsurl_openai'])

/** 从人工验收 env 提取 Provider 所需键；未知键忽略，缺键报错。 */
export function buildProviderEnvValues(values) {
  const result = {}
  for (const key of acceptanceEnvKeys) {
    const value = values[key]
    if (!value) throw new Error(`Acceptance env is missing key: ${key}`)
    result[key] = value
  }
  if (!deepseekUrlKeys.some((key) => values[key])) {
    throw new Error('Acceptance env is missing key: dsurl')
  }
  // 兼容：旧加载器按 dsurl 取 Anthropic 形态；新模板用 dsurl_anthropic 表达同一值。
  result.dsurl = values.dsurl ?? values.dsurl_anthropic ?? values.dsurl_openai
  for (const key of ['dsurl_anthropic', 'dsurl_openai']) {
    if (values[key]) result[key] = values[key]
  }
  return result
}

/** 把 Provider 键写入环境私有 0600 文件，返回该文件路径。 */
export async function writeProviderEnv(environmentRoot, values) {
  const path = resolve(environmentRoot, 'acceptance-provider.env')
  const providerValues = buildProviderEnvValues(values)
  await writeFile(
    path,
    `${Object.entries(providerValues)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')}\n`,
    { mode: 0o600 },
  )
  await chmod(path, 0o600)
  return path
}

function mention(agentId) {
  return `[@agent ${agentId}](mention://agent/${agentId})`
}

/**
 * 播种 Provider、执行者/审查者两个 Agent、fixture 代码库与含双成员的示例 Task。
 * 成员与职责通过 mention 评论建立（首人兼任双职、次人任审查者）。
 */
export async function seedManualAcceptance({
  client,
  computerId,
  fixtureRepoRoot,
  providerConfigs,
  taskTitle = '验收：智能体分配原子操作',
}) {
  const providerBySelection = new Map()
  for (const config of providerConfigs) {
    const selection = config.profile === 'deepseek' ? 'deepseek' : config.modelApi
    const provider = await client.createProvider({
      name: `人工验收 Provider (${selection})`,
      apiKey: config.apiKey,
      anthropicUrl: config.anthropicUrl,
      openaiUrl: config.openaiUrl,
      isSupportResponsesApi: config.modelApi === 'openai.responses',
      models: [{ id: config.modelId }],
    })
    providerBySelection.set(selection, { id: provider.id, config })
  }
  const agentDefinitions = [
    ['验收执行者', 'claude', 'anthropic.messages'],
    ['验收审查者', 'claude', 'anthropic.messages'],
    ['验收 Codex', 'codex', 'openai.responses'],
    ['验收 OpenCode', 'opencode', 'openai.chat'],
    ['验收 CodeBuddy', 'codebuddy', 'openai.chat'],
    ['验收 Goose', 'goose', 'openai.chat'],
    ['验收 MiMo Code', 'mimocode', 'openai.chat'],
    ['验收 Qwen Code', 'qwencode', 'anthropic.messages'],
    ['验收 Kimi Code', 'kimicode', 'anthropic.messages'],
    ['验收 Pi', 'pi', 'openai.chat'],
    ['验收 DeepSeek Harness', 'deepseekharness', 'openai.chat', 'deepseek'],
  ]
  const createdAgents = []
  for (const [name, runtimeType, modelApi, providerSelection = modelApi] of agentDefinitions) {
    const selected = providerBySelection.get(providerSelection)
    const agent = await client.createAgent({
      name,
      computerId,
      runtimeType,
      providerId: selected.id,
      modelId: selected.config.modelId,
      modelApi,
    })
    createdAgents.push(agent)
  }
  const [executor, reviewer] = createdAgents
  const repo = await client.createRepo({
    name: '验收代码库',
    computerId,
    localPath: fixtureRepoRoot,
  })
  const task = await client.createTask({ repoId: repo.id, title: taskTitle })
  await client.createComment({
    taskId: task.id,
    content: `验收示例任务：成员为 ${mention(executor.id)}（执行者）与 ${mention(reviewer.id)}（审查者）。`,
  })
  return {
    providerIds: Object.fromEntries(
      [...providerBySelection].map(([selection, provider]) => [selection, provider.id]),
    ),
    agentIds: Object.fromEntries(
      agentDefinitions.map(([, runtimeType], index) => [runtimeType, createdAgents[index].id]),
    ),
    executorAgentId: executor.id,
    reviewerAgentId: reviewer.id,
    repoId: repo.id,
    taskId: task.id,
  }
}

/** 读取环境私有文件并构造三种 Model API 及 DeepSeek Provider 配置。 */
export async function loadManualProviderConfigs(providerEnvPath) {
  return await Promise.all(
    ['claude', 'opencode', 'codex', 'deepseekharness'].map((runtimeType) =>
      loadProviderConfig(providerEnvPath, runtimeType),
    ),
  )
}

/**
 * 人工验收环境的自动播种逻辑。
 *
 * 播种对象与 Runtime 类型取自本轮实测可完成真实 Session 的组合：
 * Claude Provider（ANTHROPIC 兼容验收配置）+ 两个 claude Agent（执行者/审查者）。
 * Provider 值只从验收 env 读取并写入环境私有文件，不进日志或返回值。
 */
import { chmod, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadProviderConfig } from '../verifier/provider-config.mjs'

const anthropicEnvKeys = Object.freeze([
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_ANTHROPIC_BASE_URL',
  'ACCEPTANCE_ANTHROPIC_MODEL',
])

/** 从人工验收 env 提取 Claude Provider 所需键；未知键忽略，缺键报错。 */
export function buildClaudeEnvValues(values) {
  const result = {}
  for (const key of anthropicEnvKeys) {
    const value = values[key]
    if (!value) throw new Error(`Acceptance env is missing key: ${key}`)
    result[key] = value
  }
  return result
}

/** 把 Claude Provider 键写入环境私有 0600 文件，返回该文件路径。 */
export async function writeClaudeProviderEnv(environmentRoot, values) {
  const path = resolve(environmentRoot, 'acceptance-provider.env')
  const claudeValues = buildClaudeEnvValues(values)
  await writeFile(
    path,
    `${anthropicEnvKeys.map((key) => `${key}=${claudeValues[key]}`).join('\n')}\n`,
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
  providerConfig,
  taskTitle = '验收：智能体分配原子操作',
}) {
  const provider = await client.createProvider({
    name: '人工验收 Provider (claude)',
    apiKey: providerConfig.apiKey,
    anthropicUrl: providerConfig.anthropicUrl,
    openaiUrl: providerConfig.openaiUrl,
    isSupportResponsesApi: providerConfig.modelApi === 'openai.responses',
    models: [{ id: providerConfig.modelId }],
  })
  const executor = await client.createAgent({
    name: '验收执行者',
    computerId,
    runtimeType: 'claude',
    providerId: provider.id,
    modelId: providerConfig.modelId,
    modelApi: providerConfig.modelApi,
  })
  const reviewer = await client.createAgent({
    name: '验收审查者',
    computerId,
    runtimeType: 'claude',
    providerId: provider.id,
  })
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
  return { providerId: provider.id, executorAgentId: executor.id, reviewerAgentId: reviewer.id, repoId: repo.id, taskId: task.id }
}

/** 读取环境私有文件并构造 Claude Provider 配置。 */
export async function loadClaudeProviderConfig(providerEnvPath) {
  return loadProviderConfig(providerEnvPath, 'claude')
}

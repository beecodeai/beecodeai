/**
 * 本地验收环境的自动播种逻辑。
 *
 * 默认用占位 Provider 播种可视化业务数据（Provider、全部 Runtime Agent、Repo、
 * Credential 与多状态示例 Task），页面打开即可查看；提供验收 env 文件时
 * 改用真实密钥播种可运行 Session 的 Provider。
 * Provider 值只从验收 env 读取并写入环境私有文件，不进日志或返回值。
 */
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadProviderConfig } from '../verifier/provider-config.mjs'
import { ProductClient } from '../verifier/product-client.mjs'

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

/**
 * 无真实密钥时的占位 Provider 配置：保证 Provider/Agent/模型页面数据完整，
 * 但对应的 Agent 不能真实运行 Session。所有 Provider 共用不可用的占位地址。
 */
export const placeholderProviderConfigs = Object.freeze([
  {
    profile: 'anthropic',
    apiKey: 'acceptance-demo-key',
    anthropicUrl: 'https://acceptance.invalid',
    modelId: 'acceptance-demo-model',
    modelApi: 'anthropic.messages',
  },
  {
    profile: 'openai',
    apiKey: 'acceptance-demo-key',
    openaiUrl: 'https://acceptance.invalid',
    modelId: 'acceptance-demo-model',
    modelApi: 'openai.chat',
  },
  {
    profile: 'openaiResponses',
    apiKey: 'acceptance-demo-key',
    openaiUrl: 'https://acceptance.invalid',
    modelId: 'acceptance-demo-model',
    modelApi: 'openai.responses',
  },
  {
    profile: 'deepseek',
    apiKey: 'acceptance-demo-key',
    openaiUrl: 'https://acceptance.invalid',
    modelId: 'acceptance-demo-model',
    modelApi: 'openai.chat',
  },
  {
    profile: 'gemini',
    apiKey: 'acceptance-demo-key',
    geminiUrl: 'https://acceptance.invalid',
    modelId: 'acceptance-demo-model',
    modelApi: 'google.generative-ai',
  },
])

/** 从人工验收 env 提取 Provider 所需键；未知键忽略，缺键报错。 */
export function buildProviderEnvValues(values) {
  const result = {}
  for (const key of acceptanceEnvKeys) {
    const value = values[key]
    if (!value) throw new Error(`Acceptance env is missing key: ${key}`)
    result[key] = value
  }
  if (!values.dsurl_anthropic) {
    throw new Error('Acceptance env is missing key: dsurl_anthropic')
  }
  for (const key of ['dsurl_anthropic', 'dsurl_openai', 'gemini_apikey']) {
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

/** 宽松读取验收 env 文件：只要求无 group/other 权限，缺失键交由加载器报错。 */
export async function readAcceptanceEnvFile(envFile) {
  const file = await stat(envFile)
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Acceptance env file permissions must be 0600 or stricter')
  }
  const values = Object.create(null)
  for (const line of (await readFile(envFile, 'utf8')).split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) continue
    values[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1).trim()
  }
  return values
}

function mention(agentId) {
  return `[@agent ${agentId}](mention://agent/${agentId})`
}

/**
 * 播种 Provider、执行者/审查者两个 Agent、fixture 代码库、示例凭证与清单，
 * 以及覆盖置顶/进行中/待办/已关闭四个分组的示例 Task。
 * 成员通过 mention 评论建立（首人兼任双职、次人任审查者）。
 */
export async function seedManualAcceptance({
  client,
  computerId,
  fixtureRepoRoot,
  providerConfigs,
  taskTitle = '验收：智能体分配原子操作',
  providerNamePrefix = '人工验收 Provider',
  externalLinkUrl,
}) {
  if (!externalLinkUrl) {
    throw new Error('seedManualAcceptance requires externalLinkUrl for the T5 link fixture')
  }
  const providerBySelection = new Map()
  for (const config of providerConfigs) {
    const selection = config.profile === 'deepseek' ? 'deepseek' : config.modelApi
    const provider = await client.createProvider({
      name: `${providerNamePrefix} (${selection})`,
      apiKey: config.apiKey,
      anthropicUrl: config.anthropicUrl,
      openaiUrl: config.openaiUrl,
      geminiUrl: config.geminiUrl,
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
    ...(providerBySelection.has('google.generative-ai')
      ? [['验收 Google Antigravity', 'antigravity', 'google.generative-ai']]
      : []),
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
  const team = await client.createTeam({ name: '验收团队', description: '本地验收可见的团队' })
  const secondTeam = await client.createTeam({ name: '验收第二团队', description: '多团队分组示例' })
  for (const agent of createdAgents)
    await client.addTeamAgent({ teamId: team.id, agentId: agent.id })
  const repo = await client.createRepo({
    teamId: team.id,
    name: '验收代码库',
    computerId,
    localPath: fixtureRepoRoot,
  })
  // 置顶示例库，覆盖列表「置顶项排最前」
  await client.setRepoPinned({ repoId: repo.id, pinned: true })
  // 覆盖多 host / 单段 SCP 等来源形态；第二团队建 empty 库承接临时目录任务。
  const extraRepos = []
  for (const definition of [
    { name: '验收 GitHub 库', gitUrl: 'https://github.com/beecodeai/beecodeai.git' },
    { name: '验收 Gitee 库', gitUrl: 'https://gitee.com/beecodeai/demo-app.git' },
    { name: '验收 SCP 库', gitUrl: 'git@git.example.com:standalone.git' },
  ]) {
    extraRepos.push(
      await client.createRepo({
        teamId: team.id,
        name: definition.name,
        repoType: definition.repoType ?? 'git',
        gitUrl: definition.gitUrl,
      }),
    )
  }
  const emptyRepo = await client.createRepo({
    teamId: secondTeam.id,
    name: '临时目录',
    repoType: 'empty',
  })
  const credential = await client.createCredential({
    name: '验收演示凭证',
    scope: 'team',
    teamId: team.id,
    description: '本地验收用占位凭证，不含真实密钥',
    envText: 'DEMO_ACCEPTANCE_KEY=placeholder',
  })
  const task = await client.createTask({
    repoId: repo.id,
    title: taskTitle,
    timezone: 'Asia/Shanghai',
  })
  await client.createComment({
    taskId: task.id,
    content: `验收示例任务：成员为 ${mention(executor.id)}（执行者）与 ${mention(reviewer.id)}（审查者）。`,
    agentChanges: [
      { action: 'assign_agent', agentId: executor.id },
      { action: 'assign_agent', agentId: reviewer.id },
      { action: 'assign_role', role: 'executor', toAgentId: executor.id },
      { action: 'assign_role', role: 'reviewer', toAgentId: reviewer.id },
    ],
  })
  const backlogTask = await client.createTask({
    repoId: repo.id,
    title: '验收：待认领的示例任务',
    timezone: 'Asia/Shanghai',
  })
  const pinnedTask = await client.createTask({
    repoId: repo.id,
    title: '验收：置顶的示例任务',
    timezone: 'Asia/Shanghai',
  })
  await client.setPinned({ taskId: pinnedTask.id, pinned: true })
  // T5 桌面平台服务 fixture：图片（预览）+ .md（导出 PDF）+ 指向本地 Server 的外链。
  // attachment/upload 只设 taskId 读权限，不写任务内容；必须把 mention 写进评论，任务详情才有入口。
  const previewPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAclBMVEUvb+0xcO1Mg+95ovOqxPfV4vvy9v39/f5Ng+8xce2jv/f///+iv/dRhu/O3frM2/pQhu82dO02c+38/f79/v5NhO9ej/FRh/DN3PqrxPfW4vvz9v309/7X4/urxfesxfd6o/OkwPfM3Pqivvf+/v5fkPHhxlyPAAABFklEQVRYw+2W2W7CMBBFHWfFYxonYactW/v/vwgIIdGSmbkhT0g+7+coseyxjYlEIgqJTbO8KIs8S6vJcN06esRXw/TpB/2nDrjeOOrDt+jXd9TPbA75C+JZjPSRgiUZ7S+aTgmUykp60nCiv1R9oiAFVkCgFvwK8IksH3BQwLN+AvlEyat74A57MlMwkHKBNRjIuMAGDORcYAsGCi5QggEa+wWfY9fgiwt8g4EdF9iDgT0XmIMBdipNwAB7FsDTeGB9cB5Ic7UG/KPgmwAEplIAmMon0Tftj+LPtBtWW0drNOS78Vf1x9/Olx3N3Y8d+s5p+3eka0D/Qjg+6auA61fs6Y/u9dV/4vZO7K7vRJsM1yOR9+IMFy88NlcH6C4AAAAASUVORK5CYII=',
    'base64',
  )
  const imageAttachment = await client.uploadAttachment({
    taskId: pinnedTask.id,
    filename: 't5-preview.png',
    content: previewPng,
    mediaType: 'image/png',
  })
  const markdownAttachment = await client.uploadAttachment({
    taskId: pinnedTask.id,
    filename: 't5-export.md',
    content: Buffer.from('# T5 导出附件\n\n用于桌面 PDF 导出验收。\n'),
    mediaType: 'text/markdown',
  })
  // 下载类附件（.zip 命中下载清单）用于验收 download_file 的真实落盘。
  const downloadAttachment = await client.uploadAttachment({
    taskId: pinnedTask.id,
    filename: 't5-download.zip',
    content: Buffer.from('T5_DOWNLOAD_FIXTURE_V1'),
    mediaType: 'application/zip',
  })
  const pinnedComment = await client.createComment({
    taskId: pinnedTask.id,
    content: [
      '置顶示例任务，用于查看置顶分组。',
      '![t5-preview](' + imageAttachment.attachmentRef + ')',
      '[t5-export](' + markdownAttachment.attachmentRef + ')',
      '[t5-download](' + downloadAttachment.attachmentRef + ')',
      '[t5-link](' + externalLinkUrl + ')',
    ].join('\n\n'),
  })
  const pinnedCommentContent = pinnedComment?.content ?? ''
  if (
    !pinnedCommentContent.includes(imageAttachment.attachmentRef) ||
    !pinnedCommentContent.includes(markdownAttachment.attachmentRef) ||
    !pinnedCommentContent.includes(downloadAttachment.attachmentRef)
  ) {
    throw new Error('T5 seed: attachment mention links are missing from the pinned task comment')
  }
  const closedTask = await client.createTask({
    repoId: repo.id,
    title: '验收：已关闭的示例任务',
    timezone: 'Asia/Shanghai',
  })
  await client.closeTask({ taskId: closedTask.id })
  // 临时目录任务：挂第二团队的 empty 库。
  const noRepoTask = await client.createTask({
    repoId: emptyRepo.id,
    title: '验收：临时目录任务',
    timezone: 'Asia/Shanghai',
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
    repoIds: {
      main: repo.id,
      github: extraRepos[0].id,
      gitee: extraRepos[1].id,
      scp: extraRepos[2].id,
      empty: emptyRepo.id,
    },
    credentialId: credential.id,
    teamId: team.id,
    teamIds: { main: team.id, second: secondTeam.id },
    taskId: task.id,
    taskIds: {
      primary: task.id,
      backlog: backlogTask.id,
      pinned: pinnedTask.id,
      closed: closedTask.id,
      noRepo: noRepoTask.id,
    },
  }
}

/** 读取环境私有文件并构造各 Model API Provider 配置；有 gemini_apikey 时带 Antigravity。 */
export async function loadManualProviderConfigs(providerEnvPath) {
  const values = await readAcceptanceEnvFile(providerEnvPath)
  const runtimeTypes = ['claude', 'goose', 'codex', 'deepseekharness']
  if (values.gemini_apikey) runtimeTypes.push('antigravity')
  return await Promise.all(
    runtimeTypes.map((runtimeType) => loadProviderConfig(providerEnvPath, runtimeType)),
  )
}

/**
 * 高层编排：有验收 env 文件时用真实密钥，否则用占位配置，然后播种整套可视化数据。
 * canonical `acceptance:local` 与 `manual-acceptance` 共用这一入口，避免两套实现漂移。
 */
export async function seedAcceptanceEnvironment({
  serverUrl,
  humanToken,
  computerId,
  fixtureRepoRoot,
  environmentRoot,
  acceptanceEnvFile,
  externalLinkUrl,
}) {
  const providerConfigs = acceptanceEnvFile
    ? await loadManualProviderConfigs(
        await writeProviderEnv(environmentRoot, await readAcceptanceEnvFile(acceptanceEnvFile)),
      )
    : placeholderProviderConfigs
  const client = new ProductClient({ serverUrl, token: humanToken })
  return await seedManualAcceptance({
    client,
    computerId,
    fixtureRepoRoot,
    providerConfigs,
    providerNamePrefix: acceptanceEnvFile ? '人工验收 Provider' : '验收演示 Provider',
    externalLinkUrl,
  })
}
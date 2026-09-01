#!/usr/bin/env node
/**
 * 人工验收环境入口：启动真实三模块环境并自动播种验收所需的基础对象。
 *
 * 在 startLocalAcceptanceEnvironment 之上追加：
 * - 从 --env-file 构造最小 Provider 配置（0600，写入环境私有目录；值不进日志）
 * - 播种 1 个 Provider、2 个 Agent（执行者/审查者各一）、1 个 fixture local_path Repo
 *   与 1 个已含两名成员的示例 Task（通过 mention 评论自动建立成员与职责）
 *
 * 页面打开即可直接进入示例 Task 验收，无需手工创建基础对象。
 */
import { isAbsolute } from 'node:path'
import { readFile, stat, writeFile, chmod } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { startLocalAcceptanceEnvironment } from '../environment/local-environment.mjs'
import { ProductClient } from '../verifier/product-client.mjs'
import { loadProviderConfig } from '../verifier/provider-config.mjs'

function parseArguments(argv) {
  const result = { host: '127.0.0.1', envFile: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--host') {
      result.host = argv[++index]
      continue
    }
    if (argv[index] === '--env-file') {
      result.envFile = argv[++index]
      continue
    }
    throw new Error(`Unknown argument: ${argv[index]}`)
  }
  if (!result.envFile || !isAbsolute(result.envFile)) throw new Error('--env-file must be an absolute path')
  return result
}

/**
 * 宽松解析验收 env：只提取任务需要的键，未知键忽略（人工验收 env 可能混合多个 Credential 的变量）。
 */
async function readAcceptanceValues(envFile) {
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

/** mimocode 使用 openai 兼容协议；Boss 验收 env 以 dsurl/dskey/dsmodel 提供 DeepSeek 兼容配置 */
function buildMimocodeEnvFile(values) {
  const mapping = {
    ACCEPTANCE_OPENAI_API_KEY: 'dskey',
    ACCEPTANCE_OPENAI_BASE_URL: 'dsurl',
    ACCEPTANCE_OPENAI_MODEL: 'dsmodel',
  }
  const lines = []
  for (const [target, source] of Object.entries(mapping)) {
    const value = values[source]
    if (!value) throw new Error(`Acceptance env is missing key: ${source}`)
    lines.push(`${target}=${value}`)
  }
  return `${lines.join('\n')}\n`
}

function mention(agentId) {
  return `[@agent ${agentId}](mention://agent/${agentId})`
}

const options = parseArguments(process.argv.slice(2))
const acceptanceValues = await readAcceptanceValues(options.envFile)

const environment = await startLocalAcceptanceEnvironment(options)
try {
  const client = new ProductClient({ serverUrl: environment.network.serverUrl })
  const providerConfig = await loadProviderConfig(
    await (async () => {
      const path = resolve(environment.root, 'acceptance-provider.env')
      await writeFile(path, buildMimocodeEnvFile(acceptanceValues), { mode: 0o600 })
      await chmod(path, 0o600)
      return path
    })(),
    'mimocode',
  )

  const provider = await client.createProvider({
    name: '人工验收 Provider (mimocode)',
    env: providerConfig.env,
  })
  const executor = await client.createAgent({
    name: '验收执行者',
    computerId: environment.computerId,
    runtimeType: 'mimocode',
    providerId: provider.id,
  })
  const reviewer = await client.createAgent({
    name: '验收审查者',
    computerId: environment.computerId,
    runtimeType: 'mimocode',
    providerId: provider.id,
  })
  const repo = await client.createRepo({
    name: '验收代码库',
    computerId: environment.computerId,
    localPath: environment.fixtureRepoRoot,
  })
  const task = await client.createTask({
    repoId: repo.id,
    title: '验收：智能体分配原子操作',
  })
  await client.createComment({
    taskId: task.id,
    content: `验收示例任务：成员为 ${mention(executor.id)}（执行者）与 ${mention(reviewer.id)}（审查者）。`,
  })

  const runtimeInfo = await client.runtimeInfo(environment.computerId)
  const mimocode = runtimeInfo.items?.find((item) => item.type === 'mimocode')

  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      webappUrl: environment.network.webappUrl,
      serverUrl: environment.network.serverUrl,
      seeded: {
        providerId: provider.id,
        executorAgentId: executor.id,
        reviewerAgentId: reviewer.id,
        repoId: repo.id,
        taskId: task.id,
        mimocodeAvailability: mimocode?.availability ?? 'unknown',
      },
    })}\n`,
  )
} catch (error) {
  await environment.cleanup()
  throw error
}

// 任一服务意外退出时立即失败，避免留下"进程活着但环境已死"的状态
environment.unexpectedExit
  .then(() => {
    process.stdout.write('environment exited unexpectedly\n')
    process.exit(1)
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`)
    process.exit(1)
  })

// 保持前台运行：环境随本进程存活，SIGTERM/SIGINT 触发统一清理
const stop = async (signal) => {
  process.stdout.write(`\nreceived ${signal}, stopping environment\n`)
  await environment.cleanup()
  process.exit(0)
}
process.once('SIGINT', () => void stop('SIGINT'))
process.once('SIGTERM', () => void stop('SIGTERM'))
await new Promise(() => undefined)

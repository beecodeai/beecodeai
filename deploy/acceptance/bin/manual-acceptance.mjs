#!/usr/bin/env node
/**
 * 人工验收环境入口：启动真实三模块环境并自动播种验收所需的基础对象。
 *
 * 在 startLocalAcceptanceEnvironment 之上追加：自动创建实测可完成真实 Session 的
 * Claude Provider + 执行者/审查者两个 Agent + fixture local_path 代码库 +
 * 含双成员的示例 Task。页面打开即可直接进入示例 Task 验收，无需手工创建基础对象。
 *
 * Provider 值只从 --env-file 读取并写入环境私有 0600 文件；标准输出不包含任何值。
 */
import { isAbsolute } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import process from 'node:process'
import { startLocalAcceptanceEnvironment } from '../environment/local-environment.mjs'
import {
  loadManualProviderConfigs,
  seedManualAcceptance,
  writeProviderEnv,
} from '../environment/manual-seed.mjs'
import { ProductClient } from '../verifier/product-client.mjs'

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
  if (!result.envFile || !isAbsolute(result.envFile)) {
    throw new Error('--env-file must be an absolute path')
  }
  return result
}

/** 宽松解析人工验收 env：只提取需要的键；env 可能混合多个 Credential 的变量。 */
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

const options = parseArguments(process.argv.slice(2))
const acceptanceValues = await readAcceptanceValues(options.envFile)

const environment = await startLocalAcceptanceEnvironment(options)
try {
  const providerEnvPath = await writeProviderEnv(environment.root, acceptanceValues)
  const providerConfigs = await loadManualProviderConfigs(providerEnvPath)
  const client = new ProductClient({
    serverUrl: environment.network.serverUrl,
    token: environment.humanToken,
  })
  const seeded = await seedManualAcceptance({
    client,
    computerId: environment.computerId,
    fixtureRepoRoot: environment.fixtureRepoRoot,
    providerConfigs,
  })

  const runtimeInfo = await client.runtimeInfo(environment.computerId)
  const claude = runtimeInfo.items?.find((item) => item.type === 'claude')

  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      webappUrl: environment.network.webappUrl,
      serverUrl: environment.network.serverUrl,
      seeded: { ...seeded, claudeAvailability: claude?.availability ?? 'unknown' },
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

#!/usr/bin/env node
/**
 * 人工验收环境入口：启动真实三模块环境并自动播种验收所需的基础对象。
 *
 * 与 canonical `npm run acceptance:local` 共用 seedAcceptanceEnvironment：传 --env-file
 * 时用真实密钥播种可运行 Session 的 Provider，否则用占位数据。Provider 值只从 --env-file
 * 读取并写入环境私有 0600 文件；标准输出不包含任何值。
 */
import process from 'node:process'
import { startLocalAcceptanceEnvironment } from '../environment/local-environment.mjs'
import { parseManualAcceptanceArguments } from '../environment/manual-arguments.mjs'
import { seedAcceptanceEnvironment } from '../environment/manual-seed.mjs'
import { ProductClient } from '../verifier/product-client.mjs'

const options = parseManualAcceptanceArguments(process.argv.slice(2))

const environment = await startLocalAcceptanceEnvironment(options)
try {
  const seeded = await seedAcceptanceEnvironment({
    serverUrl: environment.network.serverUrl,
    humanToken: environment.humanToken,
    computerId: environment.computerId,
    fixtureRepoRoot: environment.fixtureRepoRoot,
    environmentRoot: environment.root,
    acceptanceEnvFile: options.envFile,
    externalLinkUrl: environment.network.webappUrl,
  })
  const client = new ProductClient({
    serverUrl: environment.network.serverUrl,
    token: environment.humanToken,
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

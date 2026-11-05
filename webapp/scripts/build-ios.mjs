#!/usr/bin/env node
/**
 * iOS 构建入口：按部署代号生成 App 显示名与 bundle id，与 Android / capacitor.config.ts 同一规则。
 *
 * 用法（在 webapp/ 下）：
 *   npm run ios:sync -- --deployment prod
 *   npm run ios:build:simulator -- --deployment prod
 *   npm run ios:build:device -- --deployment prod
 *
 * --deployment 缺省时取 BEECODEAI_APP_ENV，再缺省为 prod。
 * 名称与包名都不在这里内联：cap sync 会按 capacitor.config.ts 生成
 * ios/App/App/capacitor.config.json，本脚本读回其 appName / appId 传给 xcodebuild。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertClientDeploymentCode } from './deployment-code.mjs'

/** 读取部署代号；客户端包不允许 dev（本地运行时身份）。 */
function deploymentArg(argv) {
  const index = argv.indexOf('--deployment')
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value || value.startsWith('--')) throw new Error('缺少 --deployment <代号>')
  return value.trim().toLowerCase()
}

const webappDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const deployment = assertClientDeploymentCode(
  argv.includes('--deployment') ? deploymentArg(argv) : (process.env.BEECODEAI_APP_ENV ?? 'prod'),
)
const env = { ...process.env, BEECODEAI_APP_ENV: deployment }
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'

function run(command, args) {
  const result = spawnSync(command, args, { cwd: webappDir, stdio: 'inherit', env })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(npm, ['run', 'build'])
run(npx, ['cap', 'sync', 'ios'])

const capacitorConfigPath = path.join(webappDir, 'ios/App/App/capacitor.config.json')
const { appId, appName } = JSON.parse(readFileSync(capacitorConfigPath, 'utf8'))
if (!appName) throw new Error('ios/App/App/capacitor.config.json 缺少 appName')
if (!appId) throw new Error('ios/App/App/capacitor.config.json 缺少 appId')

if (argv.includes('--sync-only')) {
  console.log(`iOS sync done: deployment=${deployment} appName=${appName} appId=${appId}`)
  process.exit(0)
}

const destination = argv.includes('--device')
  ? 'generic/platform=iOS'
  : 'generic/platform=iOS Simulator'

run('xcodebuild', [
  '-project',
  'ios/App/App.xcodeproj',
  '-scheme',
  'App',
  '-configuration',
  'Debug',
  '-destination',
  destination,
  '-derivedDataPath',
  'ios/App/build',
  // 注意：这里产**未签名**包；模拟器上缺 entitlement 会让 Keychain 报 -34018，
  // App 连上 Server 后读会话失败、进不了登录页。做 iOS 验收 / Appium 自动化时应改用
  // Xcode 默认的模拟器临时签名（Sign to Run Locally）；真机与正式包有正常签名不受影响。
  'CODE_SIGNING_ALLOWED=NO',
  `BEECODEAI_APP_NAME=${appName}`,
  `PRODUCT_BUNDLE_IDENTIFIER=${appId}`,
  'build',
])

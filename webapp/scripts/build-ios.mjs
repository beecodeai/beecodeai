#!/usr/bin/env node
/**
 * iOS 构建入口：按部署代号生成 App 显示名，与 Android / capacitor.config.ts 同一规则。
 *
 * 用法（在 webapp/ 下）：
 *   npm run ios:sync -- --deployment prod
 *   npm run ios:build:simulator -- --deployment prod
 *   npm run ios:build:device -- --deployment prod
 *
 * --deployment 缺省时取 BEECODEAI_APP_ENV，再缺省为 prod。
 * 显示名不在这里内联：cap sync 会按 capacitor.config.ts（→ env.ts deploymentDisplayName）
 * 生成 ios/App/App/capacitor.config.json，本脚本读回其 appName 传给 xcodebuild。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDeploymentArg } from '../../deploy/deployment-code.mjs'

const webappDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const deployment = argv.includes('--deployment')
  ? parseDeploymentArg(argv)
  : (process.env.BEECODEAI_APP_ENV ?? 'prod')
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
const appName = JSON.parse(readFileSync(capacitorConfigPath, 'utf8')).appName
if (!appName) throw new Error('ios/App/App/capacitor.config.json 缺少 appName')

if (argv.includes('--sync-only')) {
  console.log(`iOS sync done: deployment=${deployment} appName=${appName}`)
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
  'CODE_SIGNING_ALLOWED=NO',
  `BEECODEAI_APP_NAME=${appName}`,
  'build',
])

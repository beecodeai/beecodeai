import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDeploymentArg } from '../../deploy/deployment-code.mjs'

const webappRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const buildId = process.env.BEECODEAI_BUILD_ID
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
if (!buildId || !/^\d{14}-[0-9a-f]{12}$/.test(buildId)) {
  throw new Error('BEECODEAI_BUILD_ID must be YYYYMMDDHHMMSS-12hex')
}
if (!output) throw new Error('--output is required')
const deployment = parseDeploymentArg(process.argv)
process.env.BEECODEAI_APP_ENV = deployment

const outputPath = resolve(output)
const webOutput = join(webappRoot, 'dist')
const androidBuild = join(webappRoot, 'android', 'app', 'build')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const gradle = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'

function run(command, args, cwd = webappRoot) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
    stdio: 'inherit',
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

rmSync(webOutput, { recursive: true, force: true })
rmSync(androidBuild, { recursive: true, force: true })
rmSync(outputPath, { recursive: true, force: true })

run(npm, ['run', 'build:production', '--', '--output', webOutput])
run(npx, ['cap', 'sync', 'android'])

// 测试包（dev flavor）保留 logcat 诊断：在 `cap sync` 生成共享配置后，
// 为 dev flavor 写一份覆盖文件。Android 资源合并规则 flavor > main，
// 所以 prod flavor（正式包）仍用 main 的安全默认 none。
const mainConfigPath = join(
  webappRoot,
  'android',
  'app',
  'src',
  'main',
  'assets',
  'capacitor.config.json',
)
const devConfig = JSON.parse(readFileSync(mainConfigPath, 'utf8'))
devConfig.android = { ...(devConfig.android ?? {}), loggingBehavior: 'production' }
const devAssetsDir = join(webappRoot, 'android', 'app', 'src', 'dev', 'assets')
mkdirSync(devAssetsDir, { recursive: true })
writeFileSync(
  join(devAssetsDir, 'capacitor.config.json'),
  `${JSON.stringify(devConfig, null, 2)}\n`,
)
run(
  gradle,
  ['clean', 'assembleProdDebug', 'assembleDevDebug', `-PbeecodeaiDeployment=${deployment}`],
  join(webappRoot, 'android'),
)

mkdirSync(outputPath, { recursive: true })
for (const [name, source] of [
  ['prod.apk', join(androidBuild, 'outputs', 'apk', 'prod', 'debug', 'app-prod-debug.apk')],
  ['dev.apk', join(androidBuild, 'outputs', 'apk', 'dev', 'debug', 'app-dev-debug.apk')],
]) {
  copyFileSync(source, join(outputPath, name))
  console.log(`Android APK: ${join(outputPath, name)}`)
}

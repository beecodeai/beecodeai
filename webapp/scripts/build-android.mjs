import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEPLOYMENT_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

/**
 * Android 打包侧的 `--deployment` 输入守卫（独立于 deploy 的正式校验）。
 * `dev` 必须拒绝：prod flavor 的 applicationId `com.beecodeai.app.dev` 会与 dev flavor 撞包。
 * 正式打包由 deploy 统一校验；这里只保护 `build-apk.sh` 的模块内排查路径不产出撞包 APK。
 */
function deploymentArg(argv) {
  const index = argv.indexOf('--deployment')
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value || value.startsWith('--')) throw new Error('缺少 --deployment <代号>')
  const code = value.trim().toLowerCase()
  if (code === 'dev') throw new Error('部署代号 "dev" 为保留字（dev 是 Android debug flavor）')
  if (!DEPLOYMENT_PATTERN.test(code)) throw new Error(`非法部署代号 "${value}"`)
  return code
}

const webappRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const buildId = process.env.BEECODEAI_BUILD_ID
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
if (!buildId || !/^\d{14}-[0-9a-f]{12}$/.test(buildId)) {
  throw new Error('BEECODEAI_BUILD_ID must be YYYYMMDDHHMMSS-12hex')
}
if (!output) throw new Error('--output is required')
const deployment = deploymentArg(process.argv)
/**
 * 打包版本：standard 是现有客户端；server 是内置服务端的手机服务端版。
 * server 版绑 targetSdk 28（assets 里解压出来的 Node/PG 要能从 App 私有目录执行），只侧载。
 */
const editionIndex = process.argv.indexOf('--edition')
const edition = editionIndex >= 0 ? process.argv[editionIndex + 1] : 'standard'
if (edition !== 'standard' && edition !== 'server')
  throw new Error('非法 --edition（standard|server）')
const editionSuffix = edition === 'server' ? 'Server' : 'Standard'
const apkSuffix = edition === 'server' ? 'server' : 'standard'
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

// 服务端版必须用仓库里的 memfd shim 覆盖 Termux 旧库，否则 PG 在 App 私有目录起不来。
if (edition === 'server') {
  run(process.execPath, ['scripts/install-runtime-shim.mjs'], webappRoot)
  // 内置 Meilisearch：产物来自 deploy/meilisearch-android（先跑它的 build.mjs），
  // 这里只负责装进 assets 树并登记 manifest——RuntimeInstaller 只安装 manifest 里的条目。
  // 跨顶层模块走命令行，不 import。
  run(
    process.execPath,
    [
      join(webappRoot, '..', 'deploy', 'meilisearch-android', 'install.mjs'),
      '--runtime',
      join(webappRoot, 'android', 'app', 'src', 'server', 'assets', 'runtime'),
    ],
    webappRoot,
  )
}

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
  [
    'clean',
    `assembleProd${editionSuffix}Debug`,
    `assembleDev${editionSuffix}Debug`,
    `-PbeecodeaiDeployment=${deployment}`,
  ],
  join(webappRoot, 'android'),
)

mkdirSync(outputPath, { recursive: true })
for (const [name, source] of [
  [
    `prod${edition === 'server' ? '-server' : ''}.apk`,
    join(
      androidBuild,
      'outputs',
      'apk',
      `prod${editionSuffix}`,
      'debug',
      `app-prod-${apkSuffix}-debug.apk`,
    ),
  ],
  [
    `dev${edition === 'server' ? '-server' : ''}.apk`,
    join(
      androidBuild,
      'outputs',
      'apk',
      `dev${editionSuffix}`,
      'debug',
      `app-dev-${apkSuffix}-debug.apk`,
    ),
  ],
]) {
  copyFileSync(source, join(outputPath, name))
  console.log(`Android APK: ${join(outputPath, name)}`)
}

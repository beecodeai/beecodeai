import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
// 第三方运行时资产（Termux deb、Pi 归档、Meilisearch 二进制）的本地目录；
// 默认由 deploy/android-runtime/build.mjs 决定（仓库根 .cache/android-runtime）。
const assetsIndex = process.argv.indexOf('--assets-dir')
const assetsArg = assetsIndex >= 0 ? process.argv[assetsIndex + 1] : undefined
if (assetsArg?.startsWith('--')) throw new Error('--assets-dir 需要一个目录')
const assetsDir = assetsArg ? resolve(assetsArg) : undefined
// 复用 build-all 已构建的 web 产物：给了 --webapp-dist 就不再自己跑 tsc + vite。
const webappDistIndex = process.argv.indexOf('--webapp-dist')
const webappDistArg = webappDistIndex >= 0 ? process.argv[webappDistIndex + 1] : undefined
if (webappDistIndex >= 0 && (!webappDistArg || webappDistArg.startsWith('--')))
  throw new Error('--webapp-dist 需要一个目录')
const webappDist = webappDistArg ? resolve(webappDistArg) : undefined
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

// 复用的产物就是 webapp/dist 本身时不要删它——build-all 传的就是这个路径。
const reuseInPlace = webappDist !== undefined && webappDist === webOutput
if (!reuseInPlace) rmSync(webOutput, { recursive: true, force: true })
rmSync(androidBuild, { recursive: true, force: true })
rmSync(outputPath, { recursive: true, force: true })

// Capacitor 只认 webapp/dist，所以复用外部产物时把它复制过来，而不是在 dist 之外再指一个目录。
if (webappDist) {
  if (!reuseInPlace) cpSync(webappDist, webOutput, { recursive: true })
} else run(npm, ['run', 'build:production', '--', '--output', webOutput])

// 服务端版的运行时产物（Termux 包、Pi、server、daemon、Meilisearch、shim、清单）全部由
// deploy/android-runtime/build.mjs 拼装，这里只负责传参。跨顶层模块走命令行，不 import。
if (edition === 'server') {
  const runtimeArgs = [
    join(webappRoot, '..', 'deploy', 'android-runtime', 'build.mjs'),
    '--runtime',
    join(webappRoot, 'android', 'app', 'src', 'server', 'assets', 'runtime'),
    '--web',
    webOutput,
  ]
  if (assetsDir) runtimeArgs.push('--assets-dir', assetsDir)
  run(process.execPath, runtimeArgs, webappRoot)
}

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

// 服务端版：对着打出来的 APK 校验"清单里的普通文件都在包里"（44613）。
// AGP 的资源合并会做隐式变换（实测把 .gz 解压并去扩展名），只有 APK 里的条目才作数。
// 没有 unzip 命令的机器降级为警告，不挡构建。
if (edition === 'server') {
  const apkPath = join(outputPath, `prod-server.apk`)
  // 只对"机器上没有 unzip"这一种情况降级；其它任何失败（APK 不存在、包损坏、清单读不出来）
  // 都必须抛出来——那正是这条校验存在的意义。注意不能用 message 里有没有 "unzip" 判断，
  // execFileSync 失败时 message 本身就带命令名，会把所有失败都吞掉。
  const hasUnzip = spawnSync('unzip', ['-v'], { stdio: 'ignore' }).status === 0
  if (!hasUnzip) {
    console.warn('跳过 APK 资产校验（unzip 不可用）')
  } else {
    const { checkApkRuntimeAssets } = await import('./check-apk-runtime-assets.mjs')
    const { checked, missing } = checkApkRuntimeAssets(apkPath)
    if (missing.length > 0) {
      throw new Error(
        `清单里有、APK 里没有：${missing.length} 个（共校验 ${checked} 个）\n  ${missing.slice(0, 5).join('\n  ')}`,
      )
    }
    console.log(`APK 运行时资产校验通过：${checked} 个普通文件全部存在`)
  }
}

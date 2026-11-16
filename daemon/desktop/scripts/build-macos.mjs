// macOS 桌面包的构建入口：Tauri App + 守护进程 + ad-hoc 签名 + DMG。
//
// 只在 macOS arm64 宿主运行；正式分发需要 Developer ID 与公证，这里只产本机可用的开发包。
// 部署代号写进 Info.plist 的 LSEnvironment：macOS 的 deployment() 走「标记 → 环境变量 → 目录名」，
// 不依赖目录名，也不往 Contents/MacOS 放普通文件（那会让 App 的签名校验失败）。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import { deploymentDisplayName } from './display-name.mjs'

const [daemonArg, outputArg, buildId] = process.argv.slice(2)
if (!daemonArg || !outputArg || !buildId) {
  throw new Error(
    'usage: node scripts/build-macos.mjs <daemon> <output-dir> <build-id> --deployment <code> --git-sha <sha>',
  )
}

function valueArg(argv, name) {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value || value.startsWith('--')) throw new Error('缺少 ' + name + ' <值>')
  return value.trim()
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(command + ' failed with exit code ' + result.status)
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

const tailArgs = process.argv.slice(5)
const deployment = valueArg(tailArgs, '--deployment').toLowerCase()
const gitSha = valueArg(tailArgs, '--git-sha')
const displayName = deploymentDisplayName(deployment)
const daemon = resolve(daemonArg)
const output = resolve(outputArg)
const root = resolve(import.meta.dirname, '..')
const repoRoot = resolve(root, '../..')
const target = 'aarch64-apple-darwin'
const plistBuddy = '/usr/libexec/PlistBuddy'

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('macOS 桌面安装包只能在 macOS arm64 宿主构建')
}
if (!existsSync(join(repoRoot, 'webapp', 'dist', 'index.html'))) {
  throw new Error('缺少 webapp/dist：请通过 deploy/build-desktop.mjs 构建，它会先生成前端产物')
}
const tauri = join(root, 'node_modules', '.bin', 'tauri')
if (!existsSync(tauri)) {
  throw new Error('缺少 Tauri CLI：请先执行 npm --prefix daemon/desktop ci')
}

// 用 --config 覆盖产品名与 bundle identifier，不改写仓库内的 tauri.conf.json。
const config = JSON.stringify({
  productName: displayName,
  identifier: 'com.beecodeai.desktop.' + deployment,
})
run(
  tauri,
  [
    'build',
    '--target',
    target,
    '--features',
    'gui,tauri/custom-protocol',
    '--bundles',
    'app',
    '--config',
    config,
    '--ci',
  ],
  {
    cwd: root,
    env: { ...process.env, BEECODEAI_BUILD_ID: buildId, BEECODEAI_DEPLOYMENT: deployment },
  },
)

const app = join(
  root,
  'src-tauri',
  'target',
  target,
  'release',
  'bundle',
  'macos',
  displayName + '.app',
)
if (!existsSync(app)) throw new Error('Tauri 未产出 App：' + app)

const macosDir = join(app, 'Contents', 'MacOS')
cpSync(daemon, join(macosDir, 'beecodeai'))
chmodSync(join(macosDir, 'beecodeai'), 0o755)

// 非 prod 桌面把本次安装脚本作为 sidecar 放进 Contents/Resources。
// 不放 Contents/MacOS：普通文件会被当作嵌套代码，DMG 挂载后 codesign 校验失败（task 44661 踩过）。
if (deployment !== 'prod') {
  const installScript = join(repoRoot, 'build', 'install-quick.sh')
  if (!existsSync(installScript)) {
    throw new Error('缺少 ' + installScript + '：请通过 deploy/build-desktop.mjs 构建')
  }
  const script = readFileSync(installScript, 'utf8')
  if (!script.includes('BUILD_ID="' + buildId + '"')) {
    throw new Error('安装脚本 buildId 与桌面构建不一致：' + installScript)
  }
  const resourcesDir = join(app, 'Contents', 'Resources')
  mkdirSync(resourcesDir, { recursive: true })
  const sidecar = join(resourcesDir, 'install-server.sh')
  cpSync(installScript, sidecar)
  // 只读 sidecar：不原地执行，不需要可执行位；避免被 codesign 当成嵌套代码。
  chmodSync(sidecar, 0o644)
}

const plist = join(app, 'Contents', 'Info.plist')
// 幂等：上一次构建留下的 LSEnvironment 先删掉，再按当前代号写入。
spawnSync(plistBuddy, ['-c', 'Delete :LSEnvironment', plist], { stdio: 'ignore' })
run(plistBuddy, ['-c', 'Add :LSEnvironment dict', plist])
run(plistBuddy, ['-c', 'Add :LSEnvironment:BEECODEAI_ENV string ' + deployment, plist])
const identifier = spawnSync(plistBuddy, ['-c', 'Print :CFBundleIdentifier', plist], {
  encoding: 'utf8',
})
if (identifier.status !== 0) throw new Error('读取 CFBundleIdentifier 失败')
if (identifier.stdout.trim() !== 'com.beecodeai.desktop.' + deployment) {
  throw new Error('bundle identifier 不符：' + identifier.stdout.trim())
}

// WKWebView 执行 ATS，而自托管 Server 支持 HTTP（与 iOS 客户端的 Info.plist 同口径）；
// 不加例外时首次连接报 -1022「requires a secure connection」。局域网/专用网络里的
// 服务器还会触发本地网络授权，用途说明与 iOS 保持一致。
spawnSync(plistBuddy, ['-c', 'Delete :NSAppTransportSecurity', plist], { stdio: 'ignore' })
run(plistBuddy, ['-c', 'Add :NSAppTransportSecurity dict', plist])
run(plistBuddy, ['-c', 'Add :NSAppTransportSecurity:NSAllowsArbitraryLoads bool true', plist])
run(plistBuddy, [
  '-c',
  'Add :NSLocalNetworkUsageDescription string 用于连接您自行部署在电脑、局域网或专用网络中的艺爪编程服务器。',
  plist,
])

run('codesign', ['--force', '--deep', '--sign', '-', app])
run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])

const base = 'beecodeai-desktop-macos-arm64'
const dmgPath = join(output, base + '.dmg')
const stage = join(output, '.stage-' + buildId)
rmSync(output, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })
cpSync(app, join(stage, displayName + '.app'), { recursive: true })
symlinkSync('/Applications', join(stage, 'Applications'))
run('hdiutil', [
  'create',
  '-volname',
  displayName,
  '-srcfolder',
  stage,
  '-ov',
  '-format',
  'UDZO',
  dmgPath,
])
rmSync(stage, { recursive: true, force: true })

const audit = {
  buildId,
  gitSha,
  deployment,
  displayName,
  signing: 'ad-hoc',
  files: {
    desktop: {
      file: 'beecodeai-desktop',
      sha256: sha256(join(macosDir, 'beecodeai-desktop')),
      size: statSync(join(macosDir, 'beecodeai-desktop')).size,
    },
    daemon: {
      file: 'beecodeai',
      sha256: sha256(join(macosDir, 'beecodeai')),
      size: statSync(join(macosDir, 'beecodeai')).size,
    },
    dmg: {
      file: base + '.dmg',
      sha256: sha256(dmgPath),
      size: statSync(dmgPath).size,
    },
  },
}
writeFileSync(join(output, base + '.audit.json'), JSON.stringify(audit, null, 2) + '\n')
console.log('[macos] DMG: ' + dmgPath)
console.log('[macos] sha256: ' + audit.files.dmg.sha256)

// Windows 桌面包的构建入口。
//
// 改桌面端（尤其 `#[cfg(windows)]` 代码）后，必须跑一次本脚本或 `deploy/build-all.mjs`：
// 本机 `cargo check --features gui` 走的是 `cfg(not(windows))` 分支，看不到 Windows 专属的
// 编译错误——历史上就有过“Linux check 通过、主干 Windows 目标编不过”的回归。
import { chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { delimiter, join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

import { packVersionFromBuildId, readVpkVersion } from './velopack-version.mjs'
import { deploymentDisplayName } from './display-name.mjs'

const buildId = process.argv[4]
if (!process.argv[2] || !process.argv[3] || !buildId) {
  throw new Error(
    'usage: node scripts/build-windows.mjs <daemon.exe> <output-dir> <build-id> --deployment <code>',
  )
}
const daemon = resolve(process.argv[2])
const output = resolve(process.argv[3])

/** 消费 deploy 入口已校验的 --deployment；这里只做本模块的 acceptance 保留检查。 */
function deploymentArg(argv) {
  const index = argv.indexOf('--deployment')
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value || value.startsWith('--')) throw new Error('缺少 --deployment <代号>')
  return value.trim().toLowerCase()
}

const deployment = deploymentArg(process.argv.slice(5))
const displayName = deploymentDisplayName(deployment)

/** 可选 --pack-version/BEECODEAI_PACK_VERSION；验收可用它产出 A/B 两个 feed（缺省从 buildId 单调映射）。 */
function packVersionArg(argv) {
  const index = argv.indexOf('--pack-version')
  const value = index >= 0 ? argv[index + 1] : undefined
  if (index >= 0 && (!value || value.startsWith('--'))) throw new Error('缺少 --pack-version <x.y.z>')
  const envValue = process.env.BEECODEAI_PACK_VERSION
  const chosen = value ?? (envValue && envValue.trim() ? envValue.trim() : undefined)
  if (!chosen) return null
  if (!/^\d+\.\d+\.\d+$/.test(chosen)) throw new Error('pack version must be x.y.z: ' + chosen)
  return chosen
}
if (deployment === 'acceptance') {
  throw new Error(
    'deployment "acceptance" is reserved by daemon install and cannot be packaged for Windows',
  )
}
const root = resolve(import.meta.dirname, '..')
const repoRoot = resolve(root, '../..')
/** 非 prod 桌面包随包携带的安装脚本 sidecar（与 exe 同级）；prod 走正式站点，不复制。 */
const installScriptName = 'install-server.sh'
const installScriptPath = join(repoRoot, 'build', 'install-quick.sh')

/**
 * 期望的 vpk 版本跟随桌面 Rust 依赖（src-tauri/Cargo.toml 的 velopack 精确 pin），
 * 不在这里另写一份；打包器与更新器库必须同版本，--noStub 才能得到「无 stub」布局。
 */
const vpkVersion = readVpkVersion()

const toolchain = {
  rustc: '1.89.0',
  cargoXwin: '0.23.1',
  clang: '19.1.7',
  velopack: vpkVersion,
  cargoXwinImage:
    'ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b',
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}


/** 读取 vpk 版本；二进制不存在或不可执行时返回 undefined。 */
function vpkVersionAt(binary) {
  try {
    const help = execFileSync(binary, ['--help'], { encoding: 'utf8', timeout: 120000 })
    return /Velopack CLI ([^\s,]+)/.exec(help)?.[1]
  } catch {
    return undefined
  }
}

/** PATH 里的 vpk（可能已被全局 dotnet tool 安装）；显式路径优先于 PATH。 */
function pathVpkCandidates(env) {
  const name = process.platform === 'win32' ? 'vpk.exe' : 'vpk'
  return (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, name))
}

/**
 * 解析顺序：BEECODEAI_VPK → 仓库内 .toolchain → PATH。
 * 版本必须等于 Rust 依赖 pin；显式路径版本不符直接报错，其余情况缺失时自动安装同一版本。
 */
function resolveVpk(version, env = process.env) {
  const explicit = env.BEECODEAI_VPK && env.BEECODEAI_VPK.trim()
  if (explicit) {
    const found = vpkVersionAt(explicit)
    if (found === version) return explicit
    throw new Error(
      `BEECODEAI_VPK 指向的 vpk 版本不符：期望 ${version}，实际 ${found ?? '不可执行'}（${explicit}）`,
    )
  }
  const installPath = join(
    root,
    '.toolchain',
    'vpk',
    process.platform === 'win32' ? 'vpk.exe' : 'vpk',
  )
  for (const candidate of [installPath, ...pathVpkCandidates(env)]) {
    if (vpkVersionAt(candidate) === version) return candidate
  }
  return installVpk(version, installPath)
}

/** 缺失时安装 Rust 依赖 pin 的同一版本（需要 dotnet 与 NuGet 访问）；装不上明确失败，不降级。 */
function installVpk(version, binary) {
  const target = join(root, '.toolchain', 'vpk')
  console.error(`[vpk] 未找到 vpk ${version}，安装到 ${target} …`)
  try {
    execFileSync(
      'dotnet',
      ['tool', 'install', '--tool-path', target, 'vpk', '--version', version],
      { stdio: 'inherit', timeout: 600_000 },
    )
  } catch (error) {
    throw new Error(
      `vpk ${version} 不可用，自动安装也失败（需要 dotnet 与 NuGet 访问）；请手动执行：dotnet tool install --tool-path ${target} vpk --version ${version}`,
      { cause: error },
    )
  }
  const found = vpkVersionAt(binary)
  if (found !== version) {
    throw new Error(`vpk 安装后版本不符：期望 ${version}，实际 ${found ?? '不可执行'}`)
  }
  return binary
}

function run(command, args, env = process.env, cwd = root) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code) =>
      code === 0 ? resolvePromise() : reject(new Error(command + ' exited ' + code)),
    )
  })
}

/**
 * 前端产物：build-all 会在本脚本之前构建好 `webapp/dist`（Windows / APK / Server 镜像共用一次构建），
 * 用 `--webapp-dist-ready` 告诉本脚本别再重复构建。单独跑本脚本时没这个开关，就自己构建一份。
 *
 * 不用「路径参数」是因为 docker 构建上下文里固定是 `webapp/dist`，传别的路径会和上下文不一致。
 */
const webappDistReady = process.argv.slice(5).includes('--webapp-dist-ready')
const webappDir = join(repoRoot, 'webapp')
if (!webappDistReady) {
  await run('npm', ['ci'], process.env, webappDir)
  await run('npm', ['run', 'build'], {
    ...process.env,
    BEECODEAI_BUILD_ID: buildId,
    BEECODEAI_APP_ENV: deployment,
    BEECODEAI_DEPLOYMENT: deployment,
  }, webappDir)
}
const vpk = resolveVpk(vpkVersion)

// 部署代号烧入二进制：Windows 桌面以它为主要身份（Velopack current 目录名不可推导）。
// 用 TAURI_CONFIG 覆盖 tauri.conf.json 里的 productName / identifier，不再改写仓库内文件。
const tauriConfig = JSON.stringify({
  productName: displayName,
  identifier: 'com.beecodeai.desktop.' + deployment,
})
const features =
  process.env.BEECODEAI_DEVTOOLS === '1'
    ? 'gui,devtools,tauri/custom-protocol'
    : 'gui,tauri/custom-protocol'
const rawDir = join(output, 'raw')
await mkdir(output, { recursive: true })
await rm(rawDir, { recursive: true, force: true })
// 编译在 docker build 里做：crates / Windows CRT-SDK / Rust target 三个 cache mount 由 Docker 管理，
// 容器内路径固定为 /work，所以新任务工作区也能复用编译产物（宿主 target 目录做不到）。
await run(
  'docker',
  [
    'buildx',
    'build',
    '--target',
    'out',
    '--build-arg',
    `CARGO_XWIN_IMAGE=${toolchain.cargoXwinImage}`,
    '--build-arg',
    `BEECODEAI_BUILD_ID=${buildId}`,
    '--build-arg',
    `BEECODEAI_DEPLOYMENT=${deployment}`,
    '--build-arg',
    `TAURI_CONFIG=${tauriConfig}`,
    '--build-arg',
    `CARGO_FEATURES=${features}`,
    '--output',
    `type=local,dest=${rawDir}`,
    '-f',
    'daemon/desktop/Dockerfile',
    '.',
  ],
  process.env,
  repoRoot,
)

const desktopExe = join(rawDir, 'beecodeai-desktop.exe')
const webView2Loader = join(rawDir, 'WebView2Loader.dll')
await stat(desktopExe)
await stat(webView2Loader)
const desktopBytes = await readFile(desktopExe)
if (!desktopBytes.includes(Buffer.from(buildId))) {
  throw new Error('Desktop Build ID is not embedded: ' + buildId)
}
if (!desktopBytes.includes(Buffer.from('com.beecodeai.desktop.' + deployment))) {
  throw new Error('Desktop deployment identity is not embedded: ' + deployment)
}

// 完整 stage：desktop + WebView2Loader + daemon seed（Velopack packDir）。
const packId = 'BeeCodeAI-Desktop-' + deployment
// --pack-version/BEECODEAI_PACK_VERSION 可显式覆盖（A/B feed 验收），缺省从 buildId 单调映射。
const packVersion = packVersionArg(process.argv.slice(5)) ?? packVersionFromBuildId(buildId)
const stage = join(output, '.stage-' + buildId)
const velopackOut = join(output, '.velopack-' + buildId)
await mkdir(output, { recursive: true })
await rm(stage, { recursive: true, force: true })
await rm(velopackOut, { recursive: true, force: true })
await mkdir(join(stage, 'daemon'), { recursive: true })
await mkdir(velopackOut, { recursive: true })
await cp(desktopExe, join(stage, 'beecodeai-desktop.exe'))
await cp(webView2Loader, join(stage, 'WebView2Loader.dll'))
await cp(daemon, join(stage, 'daemon', 'beecodeai.exe'))
if (deployment !== 'prod') {
  let script
  try {
    script = await readFile(installScriptPath, 'utf8')
  } catch (error) {
    throw new Error(
      '缺少 ' + installScriptPath + '：请通过 deploy/build-desktop.mjs 或 deploy/build-all.mjs 构建',
      { cause: error },
    )
  }
  if (!script.includes('BUILD_ID="' + buildId + '"')) {
    throw new Error('安装脚本 buildId 与桌面构建不一致：' + installScriptPath)
  }
  const sidecar = join(stage, installScriptName)
  await cp(installScriptPath, sidecar)
  // 只读 sidecar：运行时读内容再交给 bash，不需要可执行位；也避免被当成代码文件。
  await chmod(sidecar, 0o644)
}

await run(vpk, [
  '[win]',
  'pack',
  '--noStub',
  '--packId',
  packId,
  '--packVersion',
  packVersion,
  '--packTitle',
  displayName,
  '--packAuthors',
  'BeeCodeAI',
  '--runtime',
  'win-x64',
  '--channel',
  'windows',
  '--mainExe',
  'beecodeai-desktop.exe',
  '--packDir',
  stage,
  '--icon',
  join(root, 'src-tauri', 'icons', 'icon.ico'),
  '--delta',
  'None',
  '--noPortable',
  '--framework',
  'webview2',
  '--outputDir',
  velopackOut,
])

const generatedNupkgName = packId + '-' + packVersion + '-windows-full.nupkg'
const generatedNupkgPath = join(velopackOut, generatedNupkgName)
const nupkgName = 'beecodeai-desktop-windows-x64-' + buildId + '-full.nupkg'
const nupkgPath = join(velopackOut, nupkgName)
const releasesPath = join(velopackOut, 'releases.windows.json')
const velopackSetupPath = join(velopackOut, packId + '-windows-Setup.exe')
for (const required of [generatedNupkgPath, releasesPath, velopackSetupPath]) {
  await stat(required)
}
await rename(generatedNupkgPath, nupkgPath)
const releases = JSON.parse(await readFile(releasesPath, 'utf8'))
releases.FileName = nupkgName
await writeFile(releasesPath, JSON.stringify(releases, null, 2) + '\n')
const members = execFileSync('unzip', ['-Z1', nupkgPath], { encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
const requiredMembers = [
  'lib/app/beecodeai-desktop.exe',
  'lib/app/WebView2Loader.dll',
  'lib/app/daemon/beecodeai.exe',
]
if (deployment !== 'prod') requiredMembers.push('lib/app/' + installScriptName)
for (const required of requiredMembers) {
  if (!members.includes(required)) {
    throw new Error('nupkg is missing ' + required + ': ' + members.join(', '))
  }
}
if (members.some((member) => member.endsWith('_ExecutionStub.exe'))) {
  throw new Error('nupkg unexpectedly contains an execution stub (use --noStub)')
}
const nuspec = execFileSync('unzip', ['-p', nupkgPath, packId + '.nuspec'], {
  encoding: 'utf8',
})
for (const fragment of [
  '<mainExe>beecodeai-desktop.exe</mainExe>',
  '<rid>win-x64</rid>',
  '<runtimeDependencies>webview2</runtimeDependencies>',
  '<version>' + packVersion + '</version>',
]) {
  if (!nuspec.includes(fragment)) {
    throw new Error('nupkg nuspec is missing ' + fragment)
  }
}

const setupName = 'beecodeai-setup-windows-x64.exe'
const setupOut = join(output, setupName)
await cp(velopackSetupPath, setupOut)
const feedDir = join(output, 'desktop-feed')
await rm(feedDir, { recursive: true, force: true })
await mkdir(feedDir, { recursive: true })
await cp(releasesPath, join(feedDir, 'releases.windows.json'))
await cp(nupkgPath, join(feedDir, nupkgName))

const daemonStats = await stat(daemon)
const setupStats = await stat(setupOut)
// v3.1 §3.5 的 stage 形态；顶层 daemon/desktop/webView2Loader 为既有 daemon-artifacts
// 消费者保留（同一份值，不产生第二真源）。
const desktopStage = {
  file: 'beecodeai-desktop.exe',
  sha256: createHash('sha256').update(desktopBytes).digest('hex'),
  fileSize: desktopBytes.length,
}
const loaderStage = {
  file: 'WebView2Loader.dll',
  sha256: sha256(webView2Loader),
  fileSize: (await stat(webView2Loader)).size,
}
const seedStage = {
  file: 'daemon/beecodeai.exe',
  sha256: sha256(daemon),
  fileSize: daemonStats.size,
}
const audit = {
  buildId,
  deployment,
  packId,
  packTitle: displayName,
  packVersion,
  vpkVersion,
  mainExe: 'beecodeai-desktop.exe',
  stage: {
    desktop: desktopStage,
    webView2Loader: loaderStage,
    daemonSeed: seedStage,
  },
  daemon: {
    file: 'beecodeai.exe',
    sha256: seedStage.sha256,
    fileSize: seedStage.fileSize,
  },
  desktop: desktopStage,
  webView2Loader: loaderStage,
  setup: {
    file: setupName,
    sha256: sha256(setupOut),
    fileSize: setupStats.size,
  },
  feed: {
    channel: 'windows',
    files: [
      {
        file: 'releases.windows.json',
        sha256: sha256(join(feedDir, 'releases.windows.json')),
        size: (await stat(join(feedDir, 'releases.windows.json'))).size,
      },
      {
        file: nupkgName,
        sha256: sha256(join(feedDir, nupkgName)),
        size: (await stat(join(feedDir, nupkgName))).size,
      },
    ],
  },
  toolchain,
}
await writeFile(
  join(output, 'beecodeai-desktop-windows-x64.audit.json'),
  JSON.stringify(audit, null, 2) + '\n',
)
await rm(stage, { recursive: true, force: true })
await rm(velopackOut, { recursive: true, force: true })

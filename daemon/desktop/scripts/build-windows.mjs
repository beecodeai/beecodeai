// Windows 桌面包的构建入口。
//
// 改桌面端（尤其 `#[cfg(windows)]` 代码）后，必须跑一次本脚本或 `deploy/build-all.mjs`：
// 本机 `cargo check --features gui` 走的是 `cfg(not(windows))` 分支，看不到 Windows 专属的
// 编译错误——历史上就有过“Linux check 通过、主干 Windows 目标编不过”的回归。
import { chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { delimiter, join, resolve } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'

import { fileURLToPath } from 'node:url'

import { packVersionFromBuildId, readVpkVersion } from './velopack-version.mjs'
import { deploymentDisplayName } from './display-name.mjs'

// 跨模块只走子进程 CLI：缓存路径、共享编译目录的锁与 mtime 刷新都由 deploy/cargo-cache.mjs 提供。
const cargoCacheCli = fileURLToPath(new URL('../../../deploy/cargo-cache.mjs', import.meta.url))
const repositoryRootForCache = fileURLToPath(new URL('../../..', import.meta.url))
function cachePaths() {
  return JSON.parse(
    execFileSync(process.execPath, [cargoCacheCli, '--paths'], { encoding: 'utf8', cwd: repositoryRootForCache }),
  )
}

// 锁必须横跨「刷新 mtime → 编译 → 复制产物」：不在锁里就经 deploy 的 run-locked 重入自身。
if (process.env.BEECODEAI_BUILD_LOCK_HELD !== '1') {
  const { buildLock } = cachePaths()
  const reentered = spawnSync(
    process.execPath,
    [
      cargoCacheCli,
      'run-locked',
      '--lock',
      buildLock,
      '--refresh-mtimes-root',
      repositoryRootForCache,
      '--',
      process.execPath,
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit', cwd: repositoryRootForCache },
  )
  process.exit(reentered.status ?? 1)
}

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

/** 缓存目录是否已有内容（决定日志里打“命中”还是“首次”）。 */
function hasEntries(dir) {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

function elapsed(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1) + 's'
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

/** PATH 里的 vpk（全局 dotnet tool 预装）。 */
function pathVpkCandidates(env) {
  const name = process.platform === 'win32' ? 'vpk.exe' : 'vpk'
  return (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, name))
}

/**
 * vpk 是构建机的预装工具，构建只从 PATH 解析，不自动安装、不写工作区。
 * 版本必须等于 Rust 依赖 pin；找不到或版本不符直接失败，并给出预装命令。
 */
function resolveVpk(version, env = process.env) {
  let detected = null
  for (const candidate of pathVpkCandidates(env)) {
    const found = vpkVersionAt(candidate)
    if (found === version) return candidate
    if (found) detected = `${candidate}（版本 ${found}）`
  }
  const detail = detected ? `PATH 中的 vpk 版本不符：${detected}` : 'PATH 中没有 vpk'
  throw new Error(
    `vpk ${version} 不可用：${detail}。请先预装：dotnet tool install --global vpk --version ${version}，并确认 vpk 所在目录在 PATH（见 docs/release-build.md）`,
  )
}

function run(command, args, env = process.env, cwd = root, stdio = 'inherit') {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio, shell: false })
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
await mkdir(rawDir, { recursive: true })

// 编译在容器里做，但缓存目录挂在宿主机：本构建机 daemon.json 的 defaultKeepStorage 为 10GB，构建缓存会被同机其它任务
// 的构建挤掉，宿主机目录不会被回收（原因与清理方式见 docs/release-build.md「构建缓存」）。
const cachePathsResolved = cachePaths()
const caches = {
  base: cachePathsResolved.base,
  registry: cachePathsResolved.registry,
  xwin: cachePathsResolved.xwin,
  target: cachePathsResolved.target,
}
try {
  for (const dir of [caches.registry, caches.xwin, caches.target]) await mkdir(dir, { recursive: true })
} catch (error) {
  throw new Error(
    `Windows 编译缓存目录不可用：${caches.base}（${error.code ?? error.message}）；修好权限或删掉该目录后重试`,
    { cause: error },
  )
}
console.log(
  '[windows] 缓存：' +
    [
      ['registry', caches.registry],
      ['crt', caches.xwin],
      ['target', caches.target],
    ]
      .map(([name, dir]) => `${name}=${hasEntries(dir) ? '命中' : '首次'}`)
      .join(' '),
)
// tauri_build 把生成的 schema 写进 src-tauri/gen/；挂到本次构建自己的目录，
// 既不在仓库里留 root 所有的文件，也不让不同工作区的 gen 互相污染。
const genDir = join(output, '.gen-' + buildId)
await rm(genDir, { recursive: true, force: true })
await mkdir(genDir, { recursive: true })

// 「刷新 mtime → 编译 → 复制产物」必须整段在同一把跨工作区锁里：
// 只刷新不锁，两个工作区会先后刷新，后拿锁的那个仍会把源码判成 Fresh 而沿用旧产物；
// 锁外复制则会拿到另一个构建覆盖后的文件。
// 本进程由 deploy/cargo-cache.mjs run-locked 重入（见文件头），锁与 mtime 刷新都在父进程里完成，
// 本进程退出前锁不会释放。
{
  const imageStartedAt = Date.now()
  if (spawnSync('docker', ['image', 'inspect', toolchain.cargoXwinImage], { stdio: 'ignore' }).status === 0) {
    console.log('[windows] 工具链镜像已在本地，跳过拉取')
  } else {
    console.log('[windows] 本地没有工具链镜像，拉取约 955MB（首次构建）')
    await run('docker', ['pull', toolchain.cargoXwinImage], process.env, repoRoot)
  }
  console.log(`[windows] 工具链镜像就绪 ${elapsed(imageStartedAt)}`)

  // 代理从宿主透传：容器用 --network host，宿主 shell 里的 127.0.0.1 代理在容器内同样可达。
  const proxyArgs = []
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy']) {
    const value = process.env[name]
    if (value) proxyArgs.push('-e', `${name}=${value}`)
  }
  // 容器内路径固定为 /work，Rust target 里的绝对路径因此跨工作区稳定。
  const containerCommand = [
    'set -euo pipefail',
    'cargo-xwin build --release --target x86_64-pc-windows-msvc --locked --features "$CARGO_FEATURES"',
    'mkdir -p /out',
    'cp target/x86_64-pc-windows-msvc/release/beecodeai-desktop.exe /out/',
    'cp "$(ls -d target/x86_64-pc-windows-msvc/release/build/webview2-com-sys-*/out/x64/WebView2Loader.dll | tail -1)" /out/',
  ].join('\n')
  const compileStartedAt = Date.now()
  await run(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'host',
      ...(typeof process.getuid === 'function'
        ? ['--user', `${process.getuid()}:${process.getgid()}`]
        : []),
      '-e',
      'CARGO_INCREMENTAL=0',
      '-e',
      'RUSTFLAGS=-C target-feature=+crt-static',
      '-e',
      'XWIN_CACHE_DIR=/xwin',
      '-e',
      'CC_x86_64_pc_windows_msvc=/usr/bin/clang',
      '-e',
      'CXX_x86_64_pc_windows_msvc=/usr/bin/clang++',
      '-e',
      'HOME=/tmp',
      '-e',
      'PATH=/work/daemon/desktop/toolchain/clang:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      '-e',
      `BEECODEAI_BUILD_ID=${buildId}`,
      '-e',
      `BEECODEAI_DEPLOYMENT=${deployment}`,
      '-e',
      `TAURI_CONFIG=${tauriConfig}`,
      '-e',
      `CARGO_FEATURES=${features}`,
      ...proxyArgs,
      '-v',
      `${root}:/work/daemon/desktop`,
      '-v',
      `${join(repoRoot, 'webapp', 'dist')}:/work/webapp/dist:ro`,
      '-v',
      `${caches.registry}:/usr/local/cargo/registry`,
      '-v',
      `${caches.xwin}:/xwin`,
      '-v',
      `${caches.target}:/work/daemon/desktop/src-tauri/target`,
      '-v',
      `${genDir}:/work/daemon/desktop/src-tauri/gen`,
      '-v',
      `${rawDir}:/out`,
      '-w',
      '/work/daemon/desktop/src-tauri',
      toolchain.cargoXwinImage,
      'bash',
      '-c',
      containerCommand,
    ],
    process.env,
    repoRoot,
    ['inherit', 'inherit', 'inherit'],
  )
  console.log(`[windows] 交叉编译完成 ${elapsed(compileStartedAt)}`)
}
await rm(genDir, { recursive: true, force: true })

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

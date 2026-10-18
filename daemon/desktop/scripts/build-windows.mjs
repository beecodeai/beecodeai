import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { globSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

const buildId = process.argv[4]
if (!process.argv[2] || !process.argv[3] || !buildId) {
  throw new Error(
    'usage: node scripts/build-windows.mjs <daemon.exe> <output-dir> <build-id> --deployment <code>',
  )
}
const daemon = resolve(process.argv[2])
const output = resolve(process.argv[3])
/** 消费 deploy 入口已校验的 `--deployment`；这里只做本模块的 acceptance 保留检查。 */
function deploymentArg(argv) {
  const index = argv.indexOf('--deployment')
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value || value.startsWith('--')) throw new Error('缺少 --deployment <代号>')
  return value.trim().toLowerCase()
}

const deployment = deploymentArg(process.argv.slice(5))
if (deployment === 'acceptance') {
  throw new Error(
    'deployment "acceptance" is reserved by daemon install and cannot be packaged for Windows',
  )
}
const root = resolve(import.meta.dirname, '..')
const repoRoot = resolve(root, '../..')
const toolchain = {
  rustc: '1.89.0',
  cargoXwin: '0.23.1',
  clang: '19.1.7',
  nsis: '3.10',
  cargoXwinImage:
    'ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b',
}

const nsisImage = 'beecodeai-nsis:3.10'
const nsisDockerfile = join(root, 'toolchain', 'nsis', 'Dockerfile')

function ensureDockerImage(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' })
  } catch {
    execFileSync('docker', ['pull', image], { stdio: 'inherit' })
  }
}

ensureDockerImage(toolchain.cargoXwinImage)
execFileSync('docker', ['build', '--pull=false', '-t', nsisImage, '-f', nsisDockerfile, root], {
  stdio: 'inherit',
})
const binaries = join(root, 'src-tauri', 'binaries')
const cargoCache = join(root, '.cargo-cache-user')
await rm(binaries, { recursive: true, force: true })
await mkdir(binaries, { recursive: true })
await mkdir(cargoCache, { recursive: true })
await cp(daemon, join(binaries, 'beecodeai-x86_64-pc-windows-msvc.exe'))

function run(command, args, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)))
  })
}
await run('npm', ['ci'])
// 内嵌 webapp：构建 webapp 产物供 Tauri frontendDist 使用，并带同一 Build ID。
await run('npm', ['ci', '--prefix', join(repoRoot, 'webapp')])
// 与下面 tauri build 共用 process.env，避免显式 env 复制在部分环境下解析不到 npm。
process.env.BEECODEAI_BUILD_ID = buildId
// 内嵌 webapp 的 APP_ENV 与打包 deployment 同源（此前漏注入会落回 dev）。
process.env.BEECODEAI_APP_ENV = deployment
await run('npm', ['--prefix', join(repoRoot, 'webapp'), 'run', 'build'])
// tauri-codegen reads tauri.conf.json at macro-expansion time. This Tauri CLI
// version does not forward --config/TAURI_CONFIG to codegen, so write the
// deployment identity into the config for the build and restore it in finally.
// The single-instance mutex, WebView2 data dir and package metadata are then
// per-deployment without maintaining a second config file.
const tauriConfPath = join(root, "src-tauri", "tauri.conf.json")
const originalTauriConf = await readFile(tauriConfPath, "utf8")
const deploymentTauriConf = JSON.stringify(
  {
    ...JSON.parse(originalTauriConf),
    productName: `BeeCodeAI ${deployment}`,
    identifier: `com.beecodeai.desktop.${deployment}`,
  },
  null,
  2,
)
const tauriConfig = JSON.stringify({
  productName: `BeeCodeAI ${deployment}`,
  identifier: `com.beecodeai.desktop.${deployment}`,
})
const buildEnv = {
  ...process.env,
  BEECODEAI_BUILD_ID: buildId,
  TAURI_CONFIG: tauriConfig,
  RUSTFLAGS: `${process.env.RUSTFLAGS ?? ''} -C target-feature=+crt-static`.trim(),
  PATH: `${join(root, 'scripts')}:${process.env.PATH ?? ''}`,
}
const restoreTauriConf = async () => { await writeFile(tauriConfPath, originalTauriConf) }
const onSignal = () => { void restoreTauriConf().finally(() => process.exit(1)) }
process.once("SIGINT", onSignal)
process.once("SIGTERM", onSignal)
await writeFile(tauriConfPath, `${deploymentTauriConf}\n`)
try {
  await run(
    "npx",
    [
      "tauri",
      "build",
      "--no-bundle",
      "--config",
      tauriConfig,
      "--target",
      "x86_64-pc-windows-msvc",
      "--",
      "--locked",
      "--features",
      process.env.BEECODEAI_DEVTOOLS === '1' ? 'gui,devtools' : 'gui',
    ],
    buildEnv,
  )
} finally {
  process.removeListener("SIGINT", onSignal)
  process.removeListener("SIGTERM", onSignal)
  await restoreTauriConf()
}
const desktopExe = join(root, 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'beecodeai-desktop.exe')
const loaderCandidates = globSync(
  join(root, 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'build', 'webview2-com-sys-*', 'out', 'x64', 'WebView2Loader.dll'),
)
if (loaderCandidates.length === 0) {
  throw new Error('x64 WebView2Loader.dll was not produced')
}
const webView2Loader = loaderCandidates.sort().at(-1)
const desktopBytes = await readFile(desktopExe)
if (!desktopBytes.includes(Buffer.from(buildId))) {
  throw new Error(`Desktop Build ID is not embedded: ${buildId}`)
}
if (!desktopBytes.includes(Buffer.from(`com.beecodeai.desktop.${deployment}`))) {
  throw new Error(`Desktop deployment identity is not embedded: ${deployment}`)
}
const desktopDigest = createHash('sha256').update(desktopBytes).digest('hex')
const desktopAudit = join(output, 'beecodeai-desktop-windows-x64.audit.json')
const setup = join(output, 'beecodeai-windows-x64-setup.exe')
const winePath = (path) => `Z:\\workspace${path.slice(repoRoot.length).replaceAll('/', '\\')}`
await mkdir(output, { recursive: true })
// makensis 经 wine 运行；容器以当前用户身份写产物，避免 workdir 留下 root 属主文件。
// wine 需要属于当前用户的 HOME（HOME=/tmp 会被拒绝），--tmpfs 挂一个不落缓存的用户 HOME。
// tmpfs 必须显式带 exec：Docker --tmpfs 默认 noexec，wine 从 HOME/TEMP mmap 可执行页会失败。
const uid = process.getuid()
const gid = process.getgid()
await run('docker', [
  'run', '--rm',
  '--user', `${uid}:${gid}`,
  '--tmpfs', `/winehome:uid=${uid},gid=${gid},exec`,
  '-e', 'HOME=/winehome',
  '-v', `${repoRoot}:/workspace`,
  '-w', '/workspace',
  nsisImage,
  'makensis',
  '/INPUTCHARSET',
  'UTF8',
  `/DBUILD_ID=${buildId}`,
  `/DDEPLOYMENT=${deployment}`,
  `/DDAEMON_EXE=${winePath(daemon)}`,
  `/DDESKTOP_EXE=${winePath(desktopExe)}`,
  `/DWEBVIEW2_LOADER_DLL=${winePath(webView2Loader)}`,
  `/DOUTFILE=${winePath(setup)}`,
  'daemon/desktop/src-tauri/windows/installer.nsi',
], process.env)
const setupStats = await stat(setup)
const setupDigest = createHash('sha256').update(await readFile(setup)).digest('hex')
await writeFile(
  desktopAudit,
  `${JSON.stringify({
    buildId,
    deployment,
    daemon: { file: 'beecodeai.exe', sha256: createHash('sha256').update(await readFile(daemon)).digest('hex'), fileSize: (await stat(daemon)).size },
    desktop: { file: 'beecodeai-desktop.exe', sha256: desktopDigest, fileSize: (await stat(desktopExe)).size },
    webView2Loader: { file: 'WebView2Loader.dll', sha256: createHash('sha256').update(await readFile(webView2Loader)).digest('hex'), fileSize: (await stat(webView2Loader)).size },
    setup: { file: 'beecodeai-windows-x64-setup.exe', sha256: setupDigest, fileSize: setupStats.size },
    toolchain,
  }, null, 2)}\n`,
)

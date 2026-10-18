import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { globSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

import { VPK_VERSION, packVersionFromBuildId } from './velopack-version.mjs'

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

/** Velopack vpk 精确版本（与 Rust crate 同版本）；--noStub 满足「无 stub」布局。 */
const toolchain = {
  rustc: '1.89.0',
  cargoXwin: '0.23.1',
  clang: '19.1.7',
  velopack: VPK_VERSION,
  cargoXwinImage:
    'ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b',
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}


function ensureDockerImage(image) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' })
  } catch {
    execFileSync('docker', ['pull', image], { stdio: 'inherit' })
  }
}

/** vpk 解析顺序：BEECODEAI_VPK → daemon/desktop/.toolchain/vpk/vpk；断言精确版本。 */
function resolveVpk(env = process.env) {
  const candidates = []
  const explicit = env.BEECODEAI_VPK && env.BEECODEAI_VPK.trim()
  if (explicit) candidates.push(explicit)
  candidates.push(join(root, '.toolchain', 'vpk', 'vpk'))
  for (const candidate of candidates) {
    try {
      const help = execFileSync(candidate, ['--help'], { encoding: 'utf8', timeout: 120000 })
      if (!help.includes(VPK_VERSION)) {
        throw new Error('vpk version mismatch: expected ' + VPK_VERSION)
      }
      return candidate
    } catch (error) {
      if (String(error && error.message).includes('version mismatch')) throw error
    }
  }
  throw new Error(
    'vpk ' +
      VPK_VERSION +
      ' not found; set BEECODEAI_VPK or run: dotnet tool install --tool-path daemon/desktop/.toolchain/vpk vpk --version ' +
      VPK_VERSION,
  )
}

function run(command, args, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code) =>
      code === 0 ? resolvePromise() : reject(new Error(command + ' exited ' + code)),
    )
  })
}

ensureDockerImage(toolchain.cargoXwinImage)
const cargoCache = join(root, '.cargo-cache-user')
await mkdir(cargoCache, { recursive: true })
const vpk = resolveVpk()

await run('npm', ['ci'])
// 内嵌 webapp：构建 webapp 产物供 Tauri frontendDist 使用，并带同一 Build ID。
await run('npm', ['ci', '--prefix', join(repoRoot, 'webapp')])
process.env.BEECODEAI_BUILD_ID = buildId
process.env.BEECODEAI_APP_ENV = deployment
// 编译期烧入部署代号：Windows 桌面以它为主要身份（Velopack current 目录名不可推导）。
process.env.BEECODEAI_DEPLOYMENT = deployment
await run('npm', ['--prefix', join(repoRoot, 'webapp'), 'run', 'build'])

const tauriConfPath = join(root, 'src-tauri', 'tauri.conf.json')
const originalTauriConf = await readFile(tauriConfPath, 'utf8')
const deploymentTauriConf = JSON.stringify(
  {
    ...JSON.parse(originalTauriConf),
    productName: 'BeeCodeAI ' + deployment,
    identifier: 'com.beecodeai.desktop.' + deployment,
  },
  null,
  2,
)
const tauriConfig = JSON.stringify({
  productName: 'BeeCodeAI ' + deployment,
  identifier: 'com.beecodeai.desktop.' + deployment,
})
const buildEnv = {
  ...process.env,
  BEECODEAI_BUILD_ID: buildId,
  BEECODEAI_DEPLOYMENT: deployment,
  TAURI_CONFIG: tauriConfig,
  RUSTFLAGS: ((process.env.RUSTFLAGS || '') + ' -C target-feature=+crt-static').trim(),
  PATH: join(root, 'scripts') + ':' + (process.env.PATH || ''),
}
const restoreTauriConf = async () => {
  await writeFile(tauriConfPath, originalTauriConf)
}
const onSignal = () => {
  void restoreTauriConf().finally(() => process.exit(1))
}
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)
await writeFile(tauriConfPath, deploymentTauriConf + '\n')
try {
  await run(
    'npx',
    [
      'tauri',
      'build',
      '--no-bundle',
      '--config',
      tauriConfig,
      '--target',
      'x86_64-pc-windows-msvc',
      '--',
      '--locked',
      '--features',
      process.env.BEECODEAI_DEVTOOLS === '1' ? 'gui,devtools' : 'gui',
    ],
    buildEnv,
  )
} finally {
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
  await restoreTauriConf()
}

const desktopExe = join(
  root,
  'src-tauri',
  'target',
  'x86_64-pc-windows-msvc',
  'release',
  'beecodeai-desktop.exe',
)
const loaderCandidates = globSync(
  join(
    root,
    'src-tauri',
    'target',
    'x86_64-pc-windows-msvc',
    'release',
    'build',
    'webview2-com-sys-*',
    'out',
    'x64',
    'WebView2Loader.dll',
  ),
)
if (loaderCandidates.length === 0) {
  throw new Error('x64 WebView2Loader.dll was not produced')
}
const webView2Loader = loaderCandidates.sort().at(-1)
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

await run(vpk, [
  '[win]',
  'pack',
  '--noStub',
  '--packId',
  packId,
  '--packVersion',
  packVersion,
  '--packTitle',
  '艺爪编程 ' + deployment,
  '--packAuthors',
  'BeeCodeAI',
  '--runtime',
  'win-x64',
  '--channel',
  'win',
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

const nupkgName = packId + '-' + packVersion + '-full.nupkg'
const nupkgPath = join(velopackOut, nupkgName)
const releasesPath = join(velopackOut, 'releases.win.json')
const velopackSetupPath = join(velopackOut, packId + '-win-Setup.exe')
for (const required of [nupkgPath, releasesPath, velopackSetupPath]) {
  await stat(required)
}
const members = execFileSync('unzip', ['-Z1', nupkgPath], { encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean)
for (const required of [
  'lib/app/beecodeai-desktop.exe',
  'lib/app/WebView2Loader.dll',
  'lib/app/daemon/beecodeai.exe',
]) {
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

const setupOut = join(output, 'beecodeai-windows-x64-setup.exe')
await cp(velopackSetupPath, setupOut)
const feedDir = join(output, 'desktop-feed')
await rm(feedDir, { recursive: true, force: true })
await mkdir(feedDir, { recursive: true })
await cp(releasesPath, join(feedDir, 'releases.win.json'))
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
  packVersion,
  vpkVersion: VPK_VERSION,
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
    file: 'beecodeai-windows-x64-setup.exe',
    sha256: sha256(setupOut),
    fileSize: setupStats.size,
  },
  feed: {
    channel: 'win',
    files: [
      {
        file: 'releases.win.json',
        sha256: sha256(join(feedDir, 'releases.win.json')),
        size: (await stat(join(feedDir, 'releases.win.json'))).size,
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

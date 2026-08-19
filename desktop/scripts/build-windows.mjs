import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

const buildId = process.argv[4]
if (!process.argv[2] || !process.argv[3] || !buildId) {
  throw new Error('usage: node scripts/build-windows.mjs <daemon.exe> <output-dir> <build-id>')
}
const daemon = resolve(process.argv[2])
const output = resolve(process.argv[3])
const root = resolve(import.meta.dirname, '..')
const toolchain = {
  rustc: '1.89.0',
  cargoXwin: '0.23.1',
  clang: '19.1.7',
  nsis: '3.10',
  cargoXwinImage:
    'ghcr.io/rust-cross/cargo-xwin@sha256:9856b895265d4966f212228ba64802cf89337e2a2a537aa2533c1b8784cbc81b',
}

function commandVersion(command, args) {
  return execFileSync(command, args, { encoding: 'utf8' }).trim()
}

if (!commandVersion('rustc', ['--version']).includes(` ${toolchain.rustc} `))
  throw new Error(`rustc ${toolchain.rustc} is required`)
if (!commandVersion('cargo-xwin', ['--version']).includes(toolchain.cargoXwin))
  throw new Error(`cargo-xwin ${toolchain.cargoXwin} is required`)
if (!commandVersion('clang', ['--version']).includes(toolchain.clang))
  throw new Error(`clang ${toolchain.clang} is required`)
if (!commandVersion('makensis', ['/VERSION']).includes(toolchain.nsis))
  throw new Error(`NSIS ${toolchain.nsis} is required`)
const binaries = join(root, 'src-tauri', 'binaries')
await rm(binaries, { recursive: true, force: true })
await mkdir(binaries, { recursive: true })
await cp(daemon, join(binaries, 'beecodeai-x86_64-pc-windows-msvc.exe'))

function run(command, args, env = process.env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)))
  })
}
await run('npm', ['ci'])
await run('npm', ['run', 'build'])
await run('npx', [
  'tauri',
  'build',
  '--no-bundle',
  '--runner',
  'cargo-xwin',
  '--target',
  'x86_64-pc-windows-msvc',
  '--',
  '--locked',
], {
  ...process.env,
  BEECODEAI_BUILD_ID: buildId,
})
const desktopExe = join(root, 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release', 'beecodeai-desktop.exe')
const desktopDigest = createHash('sha256').update(await readFile(desktopExe)).digest('hex')
const desktopAudit = join(output, 'beecodeai-desktop-windows-x64.audit.json')
const setup = join(output, 'BeeCodeAI-Setup.exe')
await mkdir(output, { recursive: true })
await writeFile(
  desktopAudit,
  `${JSON.stringify({ buildId, sha256: desktopDigest, fileSize: (await stat(desktopExe)).size, toolchain }, null, 2)}\n`,
)
await run('makensis', [
	`/DBUILD_ID=${buildId}`,
	`/DDAEMON_EXE=${daemon}`,
  `/DDESKTOP_EXE=${desktopExe}`,
  `/DOUTFILE=${setup}`,
  join(root, 'src-tauri', 'windows', 'installer.nsi'),
])

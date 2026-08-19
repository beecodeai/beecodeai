import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const daemon = resolve(process.argv[2] ?? '')
const output = resolve(process.argv[3] ?? '')
if (!daemon || !output) throw new Error('usage: node scripts/build-windows.mjs <daemon.exe> <output-dir>')
const root = resolve(import.meta.dirname, '..')
const binaries = join(root, 'src-tauri', 'binaries')
await rm(binaries, { recursive: true, force: true })
await mkdir(binaries, { recursive: true })
await cp(daemon, join(binaries, 'beecodeai-x86_64-pc-windows-msvc.exe'))

function run(command, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)))
  })
}
await run('npm', ['install'])
await run('npm', ['run', 'build'])
await run('npx', ['tauri', 'build', '--no-bundle'])
const desktopExe = join(root, 'src-tauri', 'target', 'release', 'beecodeai-desktop.exe')
const setup = join(output, 'BeeCodeAI-Setup.exe')
await mkdir(output, { recursive: true })
await run('makensis', [
  `/DDAEMON_EXE=${daemon}`,
  `/DDESKTOP_EXE=${desktopExe}`,
  `/DOUTFILE=${setup}`,
  join(root, 'src-tauri', 'windows', 'installer.nsi'),
])

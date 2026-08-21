import { spawn } from 'node:child_process'
import { access, mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const mode = process.argv[2]
const desktopRoot = join(import.meta.dirname, '..')
const commands = {
  'compile-windows': {
    command: join(desktopRoot, 'scripts', 'cargo-xwin-docker'),
    args: ['test', '--locked', '--no-run', '--target', 'x86_64-pc-windows-msvc'],
    label: 'Compiling Windows Rust tests without executing them',
  },
  windows: {
    command: 'cargo',
    args: ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--locked'],
    label: 'Running Windows Rust tests',
  },
}
const selected = commands[mode]
if (!selected) {
  throw new Error('usage: node scripts/test-rust.mjs <compile-windows|windows>')
}

const binaries = join(desktopRoot, 'src-tauri', 'binaries')
const sidecar = join(
  binaries,
  process.platform === 'linux'
    ? 'beecodeai-x86_64-unknown-linux-gnu'
    : 'beecodeai-x86_64-pc-windows-msvc.exe',
)

let createdBinaries = false
try {
  await access(binaries)
} catch {
  await mkdir(binaries, { recursive: true })
  createdBinaries = true
}

let createdSidecar = false
try {
  await access(sidecar)
} catch {
  await writeFile(sidecar, '')
  createdSidecar = true
}

console.log(selected.label)
try {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn(selected.command, selected.args, {
      cwd: desktopRoot,
      stdio: 'inherit',
      shell: false,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`${selected.command} terminated by ${signal}`))
      } else {
        resolve(code ?? 1)
      }
    })
  })
  if (exitCode !== 0) {
    process.exitCode = exitCode
  }
} finally {
  if (createdSidecar) {
    await rm(sidecar, { force: true })
  }
  if (createdBinaries) {
    await rmdir(binaries)
  }
}

import { spawn } from 'node:child_process'
import { access, mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { sidecarName, targetForMode } from './rust-targets.mjs'

const mode = process.argv[2]
const desktopRoot = join(import.meta.dirname, '..')
const repoRoot = join(desktopRoot, '..', '..')
const commands = {
  // 发布编译走 docker run（build-windows.mjs，宿主机缓存目录）；这里仍用 Dockerfile 的 test 目标，
  // 只编不跑，缓存由 Docker 的 cache mount 管理（只影响测试编译速度，不产出发布制品）。
  'compile-windows': {
    command: 'docker',
    args: [
      'buildx',
      'build',
      '--target',
      'test',
      '--output',
      'type=cacheonly',
      '-f',
      'daemon/desktop/Dockerfile',
      '.',
    ],
    cwd: repoRoot,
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
const sidecar = join(binaries, sidecarName(targetForMode(mode, process.platform)))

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
      cwd: selected.cwd ?? desktopRoot,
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

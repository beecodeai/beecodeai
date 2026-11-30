import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveCodeBuddyLaunch } from '../../../src/runtime/codebuddy/launch'

let root: string
let previousDir: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codebuddy-launch-'))
  previousDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = root
})

afterEach(() => {
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  rmSync(root, { recursive: true, force: true })
})

function writeExecutable(path: string, content: string, mode = 0o755): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  chmodSync(path, mode)
  return path
}

describe.skipIf(process.platform === 'win32')('resolveCodeBuddyLaunch — POSIX', () => {
  it('exposes a native binary through a stable .exe symlink', () => {
    const native = writeExecutable(join(root, 'native', 'codebuddy'), '#!/bin/sh\nexit 0\n')

    const launch = resolveCodeBuddyLaunch(native, undefined)

    expect(launch.executable).toBeUndefined()
    expect(launch.packageRoot).toBeUndefined()
    expect(launch.path.endsWith('/runtime/codebuddy/codebuddy-native.exe')).toBe(true)
    expect(readlinkSync(launch.path)).toBe(realpathSync(native))
  })

  it('retargets the native symlink atomically when the binary moves', () => {
    const first = writeExecutable(join(root, 'v1', 'codebuddy'), '#!/bin/sh\nexit 0\n')
    const second = writeExecutable(join(root, 'v2', 'codebuddy'), '#!/bin/sh\nexit 0\n')

    const firstLaunch = resolveCodeBuddyLaunch(first, undefined)
    const secondLaunch = resolveCodeBuddyLaunch(second, undefined)

    expect(secondLaunch.path).toBe(firstLaunch.path)
    expect(readlinkSync(secondLaunch.path)).toBe(realpathSync(second))
  })

  it('runs a Node-script install with the engine Node and records the package root', () => {
    const entry = writeExecutable(join(root, 'pkg', 'bin', 'codebuddy'), '#!/usr/bin/env node\n')

    const launch = resolveCodeBuddyLaunch(entry, '/engine/node')

    expect(launch.path).toBe(realpathSync(entry))
    expect(launch.executable).toBe('/engine/node')
    expect(launch.packageRoot).toBe(dirname(dirname(realpathSync(entry))))
  })

  it('fails clearly when a Node-script install has no Node', () => {
    const entry = writeExecutable(join(root, 'pkg', 'bin', 'codebuddy'), '#!/usr/bin/env node\n')

    expect(() => resolveCodeBuddyLaunch(entry, undefined)).toThrow('no Node executable')
  })

  it('rejects a non-executable native binary', () => {
    const native = writeExecutable(join(root, 'native', 'codebuddy'), '#!/bin/sh\nexit 0\n', 0o644)

    expect(() => resolveCodeBuddyLaunch(native, undefined)).toThrow('not executable')
  })
})

describe('resolveCodeBuddyLaunch — Windows shapes', () => {
  it('direct-executes a native .exe', () => {
    const launch = resolveCodeBuddyLaunch('C:\\Tools\\codebuddy.exe', undefined)

    expect(launch).toEqual({ path: 'C:\\Tools\\codebuddy.exe' })
  })

  it('resolves the npm .cmd shim to its JS entry, engine Node and package root', () => {
    const launch = resolveCodeBuddyLaunch('C:\\Tools\\codebuddy.cmd', 'C:\\node.exe')

    expect(launch.path).toBe('C:\\Tools\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy')
    expect(launch.executable).toBe('C:\\node.exe')
    expect(launch.packageRoot).toBe('C:\\Tools\\node_modules\\@tencent-ai\\codebuddy-code')
  })

  it('fails clearly when the .cmd install has no Node', () => {
    expect(() => resolveCodeBuddyLaunch('C:\\Tools\\codebuddy.cmd', undefined)).toThrow(
      'no Node executable',
    )
  })
})

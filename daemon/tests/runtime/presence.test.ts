import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isRuntimeInstalled } from '../../src/runtime/presence'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `beecodeai-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

/** 造一个可执行文件（POSIX 下 which 会检查执行位）。 */
function makeExecutable(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, 0o755)
}

/** 造一个 Windows 桌面版 DSH 安装目录。 */
function makeWindowsDesktopFixture(localAppData: string, version = '0.2.1-rc.3'): void {
  const dir = join(localAppData, 'Programs', 'DeepSeek Harness')
  mkdirSync(join(dir, 'resources', 'runtime', 'primary-runtime'), { recursive: true })
  writeFileSync(join(dir, 'DeepSeek Harness.exe'), '')
  writeFileSync(join(dir, 'resources', 'app.asar'), '')
  writeFileSync(
    join(dir, 'resources', 'runtime', 'primary-runtime', 'runtime.json'),
    JSON.stringify({ desktopVersion: version, platform: 'win32', arch: 'x64' }),
  )
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('isRuntimeInstalled — 普通引擎按 PATH 判存在', () => {
  it('PATH 里有可执行文件即已安装', () => {
    const bin = makeTempDir('bin')
    makeExecutable(bin, 'claude')

    expect(isRuntimeInstalled('claude', { searchPath: bin, platform: 'linux' })).toBe(true)
  })

  it('PATH 里没有就是未安装', () => {
    const bin = makeTempDir('empty')

    expect(isRuntimeInstalled('claude', { searchPath: bin, platform: 'linux' })).toBe(false)
  })

  it('空 PATH 不会退化到当前目录查找', () => {
    expect(isRuntimeInstalled('claude', { searchPath: '  ', platform: 'linux' })).toBe(false)
  })
})

describe('isRuntimeInstalled — OpenCode 桌面版内置 CLI', () => {
  it('Windows 桌面版目录有 opencode-cli.exe + v2 version 文件即已安装', () => {
    const localAppData = makeTempDir('opencode-win')
    const root = join(localAppData, 'Programs', 'ai.opencode.desktop')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'opencode-cli.exe'), '')
    writeFileSync(join(root, 'opencode-cli.version'), '2.6.3\n')
    expect(
      isRuntimeInstalled('opencode', {
        searchPath: '',
        platform: 'win32',
        localAppData,
      }),
    ).toBe(true)
  })

  it('桌面版版本文件是 v1 时不算已安装（无 PATH CLI）', () => {
    const localAppData = makeTempDir('opencode-win-v1')
    const root = join(localAppData, 'Programs', 'ai.opencode.desktop')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'opencode-cli.exe'), '')
    writeFileSync(join(root, 'opencode-cli.version'), '1.19.6\n')
    expect(
      isRuntimeInstalled('opencode', {
        searchPath: '',
        platform: 'win32',
        localAppData,
      }),
    ).toBe(false)
  })
})

describe('isRuntimeInstalled — DeepSeek Harness 按平台看真实来源', () => {
  it('Windows 只认官方桌面版：桌面版齐全时可用', () => {
    const localAppData = makeTempDir('localappdata')
    makeWindowsDesktopFixture(localAppData)

    expect(
      isRuntimeInstalled('deepseekharness', {
        searchPath: '',
        platform: 'win32',
        arch: 'x64',
        localAppData,
      }),
    ).toBe(true)
  })

  it('Windows 上仅有 npm shim 不算可用（桌面版缺失）', () => {
    const localAppData = makeTempDir('localappdata-empty')
    const bin = makeTempDir('win-npm-bin')
    makeExecutable(bin, 'dsh')

    expect(
      isRuntimeInstalled('deepseekharness', {
        searchPath: bin,
        platform: 'win32',
        arch: 'x64',
        localAppData,
      }),
    ).toBe(false)
  })

  it('Windows ARM64 不认桌面版', () => {
    const localAppData = makeTempDir('localappdata-arm')
    makeWindowsDesktopFixture(localAppData)

    expect(
      isRuntimeInstalled('deepseekharness', {
        searchPath: '',
        platform: 'win32',
        arch: 'arm64',
        localAppData,
      }),
    ).toBe(false)
  })

  it('macOS 上桌面版或 PATH 上的 dsh 任一存在即可', () => {
    const bin = makeTempDir('mac-bin')
    makeExecutable(bin, 'dsh')

    expect(isRuntimeInstalled('deepseekharness', { searchPath: bin, platform: 'darwin' })).toBe(
      true,
    )
    expect(isRuntimeInstalled('deepseekharness', { searchPath: '', platform: 'darwin' })).toBe(
      false,
    )
  })

  it('Linux 只看 PATH 上的 dsh', () => {
    const bin = makeTempDir('linux-bin')
    makeExecutable(bin, 'dsh')

    expect(isRuntimeInstalled('deepseekharness', { searchPath: bin, platform: 'linux' })).toBe(true)
    expect(isRuntimeInstalled('deepseekharness', { searchPath: '', platform: 'linux' })).toBe(false)
  })
})

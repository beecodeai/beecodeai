import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveExternalProduct: vi.fn(),
  resolveSessionStartupProduct: vi.fn(),
}))

vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: (...args: unknown[]) => mocks.resolveExternalProduct(...args),
  resolveSessionStartupProduct: (...args: unknown[]) => mocks.resolveSessionStartupProduct(...args),
}))

import {
  assertOpenCodeVersionSupported,
  clearOpenCodeAvailabilityCache,
  desktopOpenCodeCandidates,
  isOpenCodeCliVersionOutput,
  openCodeSemver,
  resolveDesktopOpenCodeProduct,
  resolveOpenCodeProduct,
} from '../../../src/runtime/opencode/product'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `beecodeai-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function makeMacDesktopFixture(version: string): string {
  const appDir = join(makeTempDir('opencode-mac'), 'OpenCode.app')
  const resources = join(appDir, 'Contents', 'Resources')
  mkdirSync(resources, { recursive: true })
  const cli = join(resources, 'opencode-cli')
  writeFileSync(cli, '#!/bin/sh\necho opencode v2.6.3\n')
  chmodSync(cli, 0o755)
  writeFileSync(join(resources, 'opencode-cli.version'), `${version}\n`)
  return appDir
}

function makeWindowsDesktopFixture(localAppData: string, version: string): void {
  const root = join(localAppData, 'Programs', 'ai.opencode.desktop')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'opencode-cli.exe'), '')
  writeFileSync(join(root, 'opencode-cli.version'), `${version}\n`)
}

beforeEach(() => {
  vi.clearAllMocks()
  clearOpenCodeAvailabilityCache()
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('OpenCode 桌面版解析', () => {
  it('macOS app bundle 找到内置 CLI 与版本文件', () => {
    const appDir = makeMacDesktopFixture('2.6.3')
    const product = resolveDesktopOpenCodeProduct({
      platform: 'darwin',
      applicationDirs: [appDir],
    })
    expect(product).toEqual({
      kind: 'desktop',
      executable: join(appDir, 'Contents', 'Resources', 'opencode-cli'),
      version: '2.6.3',
      versionFile: join(appDir, 'Contents', 'Resources', 'opencode-cli.version'),
    })
  })

  it('Windows 安装目录为 %LOCALAPPDATA%\\Programs\\ai.opencode.desktop', () => {
    const localAppData = makeTempDir('opencode-win')
    makeWindowsDesktopFixture(localAppData, '2.6.3')
    const product = resolveDesktopOpenCodeProduct({ platform: 'win32', localAppData })
    expect(product?.executable).toBe(
      join(localAppData, 'Programs', 'ai.opencode.desktop', 'opencode-cli.exe'),
    )
    expect(product?.version).toBe('2.6.3')
  })

  it('Linux 桌面 deb 的内置 CLI 候选路径是 /usr/share/opencode/opencode-cli', () => {
    expect(desktopOpenCodeCandidates({ platform: 'linux' })).toEqual([
      {
        executable: '/usr/share/opencode/opencode-cli',
        versionFile: '/usr/share/opencode/opencode-cli.version',
      },
    ])
  })

  it('缺少 version 文件或 CLI 文件时不认桌面版', () => {
    const appDir = makeMacDesktopFixture('2.6.3')
    rmSync(join(appDir, 'Contents', 'Resources', 'opencode-cli.version'))
    expect(resolveDesktopOpenCodeProduct({ platform: 'darwin', applicationDirs: [appDir] })).toBe(
      undefined,
    )
  })
})

describe('OpenCode CLI 版本输出与 v2 门槛', () => {
  it('CLI 输出接受，Linux GUI opencode-rune 拒绝', () => {
    expect(isOpenCodeCliVersionOutput('opencode v2.6.3')).toBe(true)
    expect(isOpenCodeCliVersionOutput('opencode-rune 2.6.3 (stable)')).toBe(false)
  })

  it('v2 通过，v1 抛出版本门槛错误', () => {
    expect(() => assertOpenCodeVersionSupported('opencode v2.6.3')).not.toThrow()
    expect(() => assertOpenCodeVersionSupported('opencode 1.19.6')).toThrow(
      'OpenCode 需要 2.0.0 或更高版本',
    )
  })

  it('openCodeSemver 从 CLI 输出提取 semver', () => {
    expect(openCodeSemver({ kind: 'desktop', executable: 'x', version: '2.6.3' })).toBe('2.6.3')
    expect(openCodeSemver({ kind: 'cli', executable: 'x', version: 'opencode v2.6.3' })).toBe(
      '2.6.3',
    )
  })

  it('桌面版 <2 抛版本门槛错误', async () => {
    const appDir = makeMacDesktopFixture('1.19.6')
    await expect(
      resolveOpenCodeProduct({ platform: 'darwin', applicationDirs: [appDir] }),
    ).rejects.toThrow('OpenCode 需要 2.0.0 或更高版本')
  })

  it('PATH CLI：v2 接受，v1 抛错，GUI 输出视为不可用', async () => {
    mocks.resolveExternalProduct.mockResolvedValueOnce({
      executable: '/usr/local/bin/opencode',
      version: 'opencode v2.6.3\n',
    })
    const product = await resolveOpenCodeProduct({ platform: 'linux' })
    expect(product).toMatchObject({ kind: 'cli', executable: '/usr/local/bin/opencode' })

    mocks.resolveExternalProduct.mockResolvedValueOnce({
      executable: '/usr/local/bin/opencode',
      version: 'opencode 1.19.6\n',
    })
    await expect(resolveOpenCodeProduct({ platform: 'linux' })).rejects.toThrow(
      'OpenCode 需要 2.0.0 或更高版本',
    )

    mocks.resolveExternalProduct.mockResolvedValueOnce({
      executable: '/usr/bin/opencode',
      version: 'opencode-rune 2.6.3 (stable)\n',
    })
    // 没有桌面版候选（linux 侧按真实文件系统，本测试机没有 /usr/share/opencode）时退回 GUI 被拒
    const gui = await resolveOpenCodeProduct({ platform: 'linux' })
    if (gui === undefined) {
      expect(gui).toBeUndefined()
    } else {
      expect(gui.kind).toBe('desktop')
    }
  })
})

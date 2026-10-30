import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isDeepSeekHarnessNodeVersionSupported,
  isDeepSeekHarnessVersionSupported,
} from '../../../src/runtime/deepseekharness/compatibility'
import {
  ARM64_UNSUPPORTED_MESSAGE,
  DESKTOP_RUNTIME_REQUIRED_MESSAGE,
  getDeepSeekHarnessVersion,
  isWindowsArm64,
  resolveDeepSeekHarnessProduct,
  resolveDesktopDeepSeekHarness,
  selectDeepSeekHarnessProduct,
} from '../../../src/runtime/deepseekharness/version'

function makeDesktopFixture(version = '0.2.1-rc.3'): string {
  const localAppData = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
  const dir = join(localAppData, 'Programs', 'DeepSeek Harness')
  mkdirSync(join(dir, 'resources', 'runtime', 'primary-runtime'), { recursive: true })
  writeFileSync(join(dir, 'resources', 'app.asar'), '')
  writeFileSync(join(dir, 'DeepSeek Harness.exe'), '')
  writeFileSync(
    join(dir, 'resources', 'runtime', 'primary-runtime', 'runtime.json'),
    JSON.stringify({ desktopVersion: version }),
  )
  return localAppData
}

describe('DeepSeek Harness compatibility', () => {
  it.each([
    ['v22.18.0', false],
    ['v22.19.0', true],
    ['v23.9.0', false],
    ['v24.0.0', true],
    ['v26.1.0', true],
    ['unknown', false],
  ])('checks Node version %s', (version, supported) => {
    expect(isDeepSeekHarnessNodeVersionSupported(version)).toBe(supported)
  })

  it.each([
    ['0.1.5', false],
    ['0.1.5-rc.1', false],
    ['0.2.0-rc.2', true],
    ['0.2.0', true],
    ['0.3.0', true],
    ['1.0.0', true],
    ['unknown', false],
  ])('checks DSH version %s', (version, supported) => {
    expect(isDeepSeekHarnessVersionSupported(version)).toBe(supported)
  })
})

describe('DeepSeek Harness desktop runtime', () => {
  it('resolves the official desktop layout and asar entry', () => {
    const localAppData = makeDesktopFixture()
    try {
      const product = resolveDesktopDeepSeekHarness({
        platform: 'win32',
        arch: 'x64',
        localAppData,
      })
      expect(product).toMatchObject({
        kind: 'desktop',
        version: '0.2.1-rc.3',
        env: { ELECTRON_RUN_AS_NODE: '1' },
      })
      expect(product?.entry).toContain('app.asar')
      expect(product?.entry).toContain(join('dsh-desktop-host', 'lib', 'cli.js'))
    } finally {
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('rejects a desktop runtime below the 0.2.0 floor', () => {
    const localAppData = makeDesktopFixture('0.1.5')
    try {
      expect(
        resolveDesktopDeepSeekHarness({ platform: 'win32', arch: 'x64', localAppData }),
      ).toBeUndefined()
    } finally {
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('throws an actionable error when Windows has no desktop runtime', async () => {
    const localAppData = mkdtempSync(join(tmpdir(), 'dsh-empty-'))
    try {
      await expect(
        resolveDeepSeekHarnessProduct({ platform: 'win32', arch: 'x64', localAppData }),
      ).rejects.toThrow(DESKTOP_RUNTIME_REQUIRED_MESSAGE)
      await expect(
        getDeepSeekHarnessVersion({ platform: 'win32', localAppData }),
      ).resolves.toBeUndefined()
    } finally {
      rmSync(localAppData, { recursive: true, force: true })
    }
  })

  it('marks Windows ARM64 as unsupported even under x64 emulation', async () => {
    await expect(
      resolveDeepSeekHarnessProduct({ platform: 'win32', arch: 'arm64' }),
    ).rejects.toThrow(ARM64_UNSUPPORTED_MESSAGE)
    expect(isWindowsArm64({ PROCESSOR_ARCHITEW6432: 'ARM64' }, 'win32')).toBe(true)
    expect(isWindowsArm64({ PROCESSOR_ARCHITECTURE: 'ARM64' }, 'win32')).toBe(true)
    expect(isWindowsArm64({}, 'linux')).toBe(false)
  })
})
describe('macOS hybrid runtime selection', () => {
  const desktop = (version: string) => ({
    kind: 'desktop' as const,
    executable: 'desktop',
    entry: 'entry',
    version,
    env: { ELECTRON_RUN_AS_NODE: '1' },
  })
  const npm = (version: string) => ({
    kind: 'npm' as const,
    executable: 'npm',
    version,
    nodeExecutable: 'node',
  })

  it.each([
    ['0.2.1-rc.3', '0.2.1-rc.5', 'npm'],
    ['0.2.1-rc.5', '0.2.1-rc.3', 'desktop'],
    ['0.2.1-rc.5', '0.2.1-rc.5', 'desktop'],
    ['0.2.1-rc.6', '0.2.1-rc.5', 'desktop'],
  ])('selects the newer runtime for %s vs %s', (desktopVersion, npmVersion, kind) => {
    expect(selectDeepSeekHarnessProduct(desktop(desktopVersion), npm(npmVersion))?.kind).toBe(kind)
  })

  it('falls back to whichever runtime exists', () => {
    expect(selectDeepSeekHarnessProduct(desktop('0.2.1-rc.3'), undefined)?.kind).toBe('desktop')
    expect(selectDeepSeekHarnessProduct(undefined, npm('0.2.1-rc.5'))?.kind).toBe('npm')
    expect(selectDeepSeekHarnessProduct(undefined, undefined)).toBeUndefined()
  })
})
describe('macOS desktop fixture validation', () => {
  function makeMacDesktopFixture(version = '0.2.1-rc.3', arch = 'arm64'): string {
    const appDir = mkdtempSync(join(tmpdir(), 'dsh-mac-version-'))
    mkdirSync(join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime'), {
      recursive: true,
    })
    mkdirSync(join(appDir, 'Contents', 'MacOS'), { recursive: true })
    writeFileSync(join(appDir, 'Contents', 'Resources', 'app.asar'), '')
    writeFileSync(join(appDir, 'Contents', 'MacOS', 'DeepSeek Harness'), '')
    writeFileSync(
      join(appDir, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'runtime.json'),
      JSON.stringify({ desktopVersion: version, platform: 'darwin', arch }),
    )
    return appDir
  }

  it('accepts the arm64 layout at 0.2.0+', () => {
    const appDir = makeMacDesktopFixture()
    try {
      expect(
        resolveDesktopDeepSeekHarness({ platform: 'darwin', applicationDirs: [appDir] }),
      ).toMatchObject({ kind: 'desktop', version: '0.2.1-rc.3' })
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('rejects x64 and below-0.2.0 macOS layouts', () => {
    const x64 = makeMacDesktopFixture('0.2.1-rc.3', 'x64')
    const old = makeMacDesktopFixture('0.1.5')
    try {
      expect(
        resolveDesktopDeepSeekHarness({ platform: 'darwin', applicationDirs: [x64] }),
      ).toBeUndefined()
      expect(
        resolveDesktopDeepSeekHarness({ platform: 'darwin', applicationDirs: [old] }),
      ).toBeUndefined()
    } finally {
      rmSync(x64, { recursive: true, force: true })
      rmSync(old, { recursive: true, force: true })
    }
  })
})

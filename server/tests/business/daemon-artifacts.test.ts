import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readDaemonArtifactMetadata,
  resolveArtifactDisplayName,
  resolveDaemonInstallPlan,
} from '../../src/daemon-artifacts.js'

const BUILD_ID = '20260917000001-aaaaaaaaaaaa'
const OTHER_BUILD_ID = '20260917000002-bbbbbbbbbbbb'

let root: string

function writeMetadata(buildId: string, files: Array<Record<string, unknown>>): void {
  const dir = join(root, buildId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      schemaVersion: 2,
      buildId,
      gitSha: 'f'.repeat(40),
      createdAt: 1,
      files,
    }),
  )
}

function fileEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    kind: 'daemon',
    platform: 'windows',
    arch: 'x64',
    format: 'raw',
    sha256: 'a'.repeat(64),
    size: 1,
    ...overrides,
  }
  // 清单现在必须带存储对象名/长度/哈希；测试默认与原件一致，需要时用 overrides 覆盖。
  return {
    ...entry,
    storedFile: entry.storedFile ?? entry.file,
    storedSize: entry.storedSize ?? entry.size,
    storedSha256: entry.storedSha256 ?? entry.sha256,
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'daemon-artifacts-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('resolveDaemonInstallPlan', () => {
  it('selects kind=daemon, not the Windows Setup entry', () => {
    writeMetadata(BUILD_ID, [
      fileEntry({
        kind: 'setup',
        file: 'beecodeai-setup-windows-x64.exe',
        format: 'exe',
      }),
      fileEntry({
        file: 'beecodeai-windows-x64.exe',
        sha256: 'c'.repeat(64),
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toEqual({
      buildId: BUILD_ID,
      path: `/dl/${BUILD_ID}/beecodeai-windows-x64.exe`,
      sha256: 'c'.repeat(64),
      storedFile: 'beecodeai-windows-x64.exe',
    })
  })

  it('resolves raw linux and macOS daemons', () => {
    writeMetadata(BUILD_ID, [
      fileEntry({
        platform: 'linux',
        file: 'beecodeai-linux-x64',
        sha256: '1'.repeat(64),
      }),
      fileEntry({
        platform: 'macos',
        arch: 'arm64',
        file: 'beecodeai-macos-arm64',
        sha256: '2'.repeat(64),
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'linux', 'x64')?.path).toBe(
      `/dl/${BUILD_ID}/beecodeai-linux-x64`,
    )
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'macos', 'arm64')?.path).toBe(
      `/dl/${BUILD_ID}/beecodeai-macos-arm64`,
    )
  })

  it('rejects a setup entry posing as the Windows daemon', () => {
    writeMetadata(BUILD_ID, [
      fileEntry({
        kind: 'setup',
        file: 'beecodeai-setup-windows-x64.exe',
        format: 'exe',
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toBeNull()
  })

  it('returns null when platform or arch is absent', () => {
    writeMetadata(BUILD_ID, [fileEntry({ platform: 'linux', file: 'beecodeai-linux-x64' })])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toBeNull()
    expect(resolveDaemonInstallPlan(root, BUILD_ID, null, 'x64')).toBeNull()
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'linux', null)).toBeNull()
  })
})

describe('resolveArtifactDisplayName', () => {
  it('resolves setup and app displayName by exact file name', () => {
    writeMetadata(BUILD_ID, [
      fileEntry({
        kind: 'setup',
        file: 'beecodeai-setup-windows-x64.exe',
        format: 'exe',
        displayName: `艺爪编程安装程序-${BUILD_ID}.exe`,
      }),
      fileEntry({
        kind: 'app',
        platform: 'android',
        arch: 'universal',
        format: 'apk',
        file: 'beecodeai-app-android.apk',
        displayName: `艺爪编程-正式版-${BUILD_ID}.apk`,
      }),
    ])
    expect(
      resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/beecodeai-setup-windows-x64.exe`),
    ).toBe(`艺爪编程安装程序-${BUILD_ID}.exe`)
    expect(resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/beecodeai-app-android.apk`)).toBe(
      `艺爪编程-正式版-${BUILD_ID}.apk`,
    )
    expect(resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/unknown.bin`)).toBeUndefined()
    expect(resolveArtifactDisplayName(root, '/dl/not-a-build/x')).toBeUndefined()
  })

  it('returns undefined for artifacts without displayName', () => {
    writeMetadata(BUILD_ID, [fileEntry({ file: 'beecodeai-windows-x64.exe' })])
    expect(
      resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/beecodeai-windows-x64.exe`),
    ).toBeUndefined()
  })
})

describe('readDaemonArtifactMetadata', () => {
  it('rejects metadata whose buildId does not match its directory', () => {
    writeMetadata(BUILD_ID, [])
    mkdirSync(join(root, OTHER_BUILD_ID), { recursive: true })
    writeFileSync(
      join(root, OTHER_BUILD_ID, 'metadata.json'),
      JSON.stringify({
        schemaVersion: 2,
        buildId: BUILD_ID,
        gitSha: 'f'.repeat(40),
        createdAt: 1,
        files: [],
      }),
    )
    expect(readDaemonArtifactMetadata(root, OTHER_BUILD_ID)).toBeNull()
  })
})

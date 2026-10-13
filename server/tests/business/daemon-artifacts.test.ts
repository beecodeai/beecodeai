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

function writeMetadata(
  buildId: string,
  targets: Array<Record<string, unknown>>,
  apps: Array<Record<string, unknown>> = [],
): void {
  const dir = join(root, buildId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      schemaVersion: 1,
      buildId,
      gitSha: 'f'.repeat(40),
      createdAt: 1,
      targets,
      apps,
    }),
  )
}

function metadataTarget(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    platform: 'windows',
    arch: 'x64',
    format: 'raw',
    sha256: 'a'.repeat(64),
    size: 1,
    ...overrides,
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'daemon-artifacts-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('resolveDaemonInstallPlan', () => {
  it('selects the daemon target by exact target name, not the Windows Setup entry', () => {
    writeMetadata(BUILD_ID, [
      // The installer entry shares platform/arch and is listed first on purpose:
      // selection must not depend on metadata.targets order.
      metadataTarget({
        target: 'windows-x64-setup',
        file: 'beecodeai-windows-x64-setup.exe',
        format: 'exe',
        sha256: 'b'.repeat(64),
      }),
      metadataTarget({
        target: 'windows-x64',
        file: 'beecodeai-windows-x64.exe',
        sha256: 'c'.repeat(64),
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toEqual({
      buildId: BUILD_ID,
      path: `/dl/${BUILD_ID}/beecodeai-windows-x64.exe`,
      sha256: 'c'.repeat(64),
    })
  })

  it('resolves canonical linux and macOS target names', () => {
    writeMetadata(BUILD_ID, [
      metadataTarget({
        target: 'linux-x64',
        platform: 'linux',
        file: 'beecodeai-linux-x64.tar.gz',
        format: 'tar.gz',
        sha256: '1'.repeat(64),
      }),
      metadataTarget({
        target: 'macos-arm64',
        platform: 'macos',
        arch: 'arm64',
        file: 'beecodeai-macos-arm64.zip',
        format: 'zip',
        sha256: '2'.repeat(64),
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'linux', 'x64')?.path).toBe(
      `/dl/${BUILD_ID}/beecodeai-linux-x64.tar.gz`,
    )
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'macos', 'arm64')?.path).toBe(
      `/dl/${BUILD_ID}/beecodeai-macos-arm64.zip`,
    )
  })

  it('rejects a pre-T8 Windows target that is not a raw daemon artifact', () => {
    writeMetadata(BUILD_ID, [
      metadataTarget({
        target: 'windows-x64',
        file: 'beecodeai-windows-x64-setup.exe',
        format: 'exe',
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toBeNull()
  })

  it('returns null when the exact target name is absent', () => {
    writeMetadata(BUILD_ID, [
      metadataTarget({
        target: 'windows-x64-setup',
        file: 'beecodeai-windows-x64-setup.exe',
        format: 'exe',
      }),
      metadataTarget({
        target: 'linux-x64',
        platform: 'linux',
        file: 'beecodeai-linux-x64.tar.gz',
        format: 'tar.gz',
      }),
    ])
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'windows', 'x64')).toBeNull()
    expect(resolveDaemonInstallPlan(root, BUILD_ID, null, 'x64')).toBeNull()
    expect(resolveDaemonInstallPlan(root, BUILD_ID, 'linux', null)).toBeNull()
  })
})

describe('resolveArtifactDisplayName', () => {
  it('resolves the target displayName by exact file name', () => {
    writeMetadata(BUILD_ID, [
      metadataTarget({
        target: 'windows-x64-setup',
        file: 'beecodeai-windows-x64-setup.exe',
        format: 'exe',
        displayName: `艺爪编程安装程序-${BUILD_ID}.exe`,
      }),
    ])
    expect(
      resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/beecodeai-windows-x64-setup.exe`),
    ).toBe(`艺爪编程安装程序-${BUILD_ID}.exe`)
  })

  it('resolves an app displayName and returns undefined without a match', () => {
    writeMetadata(
      BUILD_ID,
      [],
      [
        {
          name: 'prod',
          file: 'beecodeai-android-prod.apk',
          displayName: `艺爪编程-正式版-${BUILD_ID}.apk`,
          sha256: 'a'.repeat(64),
          size: 1,
        },
      ],
    )
    expect(resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/beecodeai-android-prod.apk`)).toBe(
      `艺爪编程-正式版-${BUILD_ID}.apk`,
    )
    expect(resolveArtifactDisplayName(root, `/dl/${BUILD_ID}/unknown.bin`)).toBeUndefined()
    expect(resolveArtifactDisplayName(root, '/dl/not-a-build/x')).toBeUndefined()
  })

  it('returns undefined for artifacts without displayName', () => {
    writeMetadata(BUILD_ID, [
      metadataTarget({ target: 'windows-x64', file: 'beecodeai-windows-x64.exe' }),
    ])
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
        schemaVersion: 1,
        buildId: BUILD_ID,
        gitSha: 'f'.repeat(40),
        createdAt: 1,
        targets: [],
      }),
    )
    expect(readDaemonArtifactMetadata(root, OTHER_BUILD_ID)).toBeNull()
  })
})

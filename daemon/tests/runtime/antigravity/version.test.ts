import { describe, expect, it, vi } from 'vitest'
import {
  antigravityManifestPlatform,
  resolveLatestEngineVersion,
} from '../../../src/runtime/engine-latest-version'

describe('antigravity manifest version lookup', () => {
  it('maps platform/arch/libc to the official manifest platform keys', () => {
    expect(antigravityManifestPlatform({ platform: 'linux', arch: 'x64', musl: false })).toBe(
      'linux_amd64',
    )
    expect(antigravityManifestPlatform({ platform: 'linux', arch: 'arm64', musl: true })).toBe(
      'linux_arm64_musl',
    )
    expect(antigravityManifestPlatform({ platform: 'darwin', arch: 'arm64' })).toBe('darwin_arm64')
    expect(antigravityManifestPlatform({ platform: 'win32', arch: 'x64' })).toBe('windows_amd64')
    expect(antigravityManifestPlatform({ platform: 'android', arch: 'arm64' })).toBe(
      'android_arm64',
    )
    expect(antigravityManifestPlatform({ platform: 'freebsd', arch: 'x64' })).toBeUndefined()
  })

  it('fetches the platform manifest URL and extracts the semver version', async () => {
    const fetchJson = vi.fn(async () => ({ version: 'v1.5.32' }))
    const fetchText = vi.fn()
    const version = await resolveLatestEngineVersion(
      'antigravity',
      { fetchJson, fetchText },
      { platform: 'linux', arch: 'x64', musl: false },
    )
    expect(version).toBe('1.5.32')
    expect(fetchJson).toHaveBeenCalledWith(
      'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json',
      5_000,
    )
    expect(fetchText).not.toHaveBeenCalled()
  })

  it('returns undefined when the manifest is unavailable or malformed', async () => {
    const fetchText = vi.fn()
    expect(
      await resolveLatestEngineVersion(
        'antigravity',
        {
          fetchJson: vi.fn(async () => {
            throw new Error('HTTP 503')
          }),
          fetchText,
        },
        { platform: 'linux', arch: 'x64', musl: false },
      ),
    ).toBeUndefined()
    expect(
      await resolveLatestEngineVersion(
        'antigravity',
        { fetchJson: vi.fn(async () => ({})), fetchText },
        { platform: 'linux', arch: 'x64', musl: false },
      ),
    ).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import {
  BtrfsMetadataInsufficientError,
  classifyMetadataRunway,
  createBtrfsHealthService,
  parseBtrfsFilesystemUsage,
} from '../../src/resources/btrfs-health'

const accounting = {
  totalBytes: 73_014_444_032,
  usedBytes: 38_964_101_120,
  mayUseBytes: 16_659_513_344,
  reservedBytes: 42_172_416,
  pinnedBytes: 90_324_992,
  readonlyBytes: 65_536,
  zoneUnusableBytes: 0,
  chunkSizeBytes: 1_073_741_824,
}

describe('Btrfs metadata runway', () => {
  it('combines reusable metadata space with new DUP chunks', async () => {
    const service = createBtrfsHealthService({
      targetPath: '/data/tasks',
      platform: 'linux',
      resolveFilesystem: async () => ({ type: 'btrfs', uuid: 'fs-1' }),
      readAccounting: async () => accounting,
      readUsage: async () => ({
        metadataRatio: 2,
        deviceUnallocatedBytes: 21_475_885_056,
        deviceCount: 1,
        multipleProfiles: false,
      }),
    })

    await expect(service.read()).resolves.toEqual({
      status: 'ok',
      path: '/data/tasks',
      metadataRunway: {
        chunks: 26.073013305664062,
        currentChunks: 16.073013305664062,
        expandableChunks: 10,
        chunkSizeBytes: 1_073_741_824,
        warningChunks: 8,
        criticalChunks: 4,
      },
    })
  })

  it('uses strict 8/4 chunk boundaries', () => {
    expect(classifyMetadataRunway(8)).toBe('ok')
    expect(classifyMetadataRunway(7.999)).toBe('warning')
    expect(classifyMetadataRunway(4)).toBe('warning')
    expect(classifyMetadataRunway(3.999)).toBe('critical')
  })

  it('blocks only a confirmed critical runway', async () => {
    const critical = createBtrfsHealthService({
      targetPath: '/data/tasks',
      platform: 'linux',
      resolveFilesystem: async () => ({ type: 'btrfs', uuid: 'fs-1' }),
      readAccounting: async () => ({
        ...accounting,
        totalBytes: 4_294_967_296,
        usedBytes: 1_073_741_824,
        mayUseBytes: 0,
        reservedBytes: 0,
        pinnedBytes: 0,
        readonlyBytes: 0,
      }),
      readUsage: async () => ({
        metadataRatio: 2,
        deviceUnallocatedBytes: 0,
        deviceCount: 1,
        multipleProfiles: false,
      }),
    })

    await expect(critical.assertCanCreate()).rejects.toBeInstanceOf(BtrfsMetadataInsufficientError)
  })

  it('does not block when the filesystem is not Btrfs or runway is unavailable', async () => {
    const notBtrfs = createBtrfsHealthService({
      targetPath: '/data/tasks',
      platform: 'linux',
      resolveFilesystem: async () => ({ type: 'ext4', uuid: 'fs-1' }),
      readAccounting: async () => {
        throw new Error('must not read accounting')
      },
      readUsage: async () => {
        throw new Error('must not read usage')
      },
    })
    await expect(notBtrfs.assertCanCreate()).resolves.toMatchObject({ status: 'not_btrfs' })

    const unsupported = createBtrfsHealthService({
      targetPath: '/data/tasks',
      platform: 'linux',
      resolveFilesystem: async () => ({ type: 'btrfs', uuid: 'fs-1' }),
      readAccounting: async () => accounting,
      readUsage: async () => ({
        metadataRatio: 2,
        deviceUnallocatedBytes: 20_000,
        deviceCount: 2,
        multipleProfiles: false,
      }),
    })
    await expect(unsupported.assertCanCreate()).resolves.toMatchObject({
      status: 'unavailable',
      error: expect.stringContaining('multi-device'),
    })
  })

  it('short-circuits btrfs probing on non-Linux platforms', async () => {
    const service = createBtrfsHealthService({
      targetPath: 'C:\\Users\\guysk\\.beecodeai-v6\\tasks',
      platform: 'win32',
      resolveFilesystem: async () => {
        throw new Error('must not resolve filesystem on non-Linux')
      },
      readAccounting: async () => {
        throw new Error('must not read accounting')
      },
      readUsage: async () => {
        throw new Error('must not read usage')
      },
    })

    await expect(service.read()).resolves.toEqual({
      status: 'not_btrfs',
      path: 'C:\\Users\\guysk\\.beecodeai-v6\\tasks',
      filesystemType: '',
    })
  })
})

describe('parseBtrfsFilesystemUsage', () => {
  it('extracts the ratio, physical unallocated bytes and device count', () => {
    const output = `Overall:
    Device unallocated:               21475885056
    Metadata ratio:                           2.00
    Multiple profiles:                          no

Unallocated:
   /dev/nvme0n1p3                    21475885056
`

    expect(parseBtrfsFilesystemUsage(output)).toEqual({
      metadataRatio: 2,
      deviceUnallocatedBytes: 21_475_885_056,
      deviceCount: 1,
      multipleProfiles: false,
    })
  })

  it('accepts unprivileged output with hidden per-device rows', () => {
    const output = `Overall:
    Device unallocated:               21475885056
    Metadata ratio:                           2.00
    Multiple profiles:                          no

Metadata,DUP: Size:73014444032, Used:38874595328
`
    expect(parseBtrfsFilesystemUsage(output)).toMatchObject({
      metadataRatio: 2,
      deviceUnallocatedBytes: 21_475_885_056,
      deviceCount: 0,
    })
  })
})

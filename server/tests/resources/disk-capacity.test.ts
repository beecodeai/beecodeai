import { describe, expect, it, vi } from 'vitest'
import {
  createDiskCapacityService,
  DiskCapacityUnavailableError,
  DiskSpaceInsufficientError,
} from '../../src/resources/disk-capacity'

const statfs = async () => ({
  blocks: 1000n,
  bavail: 250n,
  bsize: 4096n,
})

describe('DiskCapacityService', () => {
  it('classifies 75% usage as warning when warning threshold is 70%', async () => {
    const service = createDiskCapacityService({
      targetPath: '/data/tasks',
      exists: () => true,
      dirname: () => '/',
      statfs,
      thresholds: { warningPercent: 70, blockPercent: 95 },
    })

    await expect(service.read()).resolves.toMatchObject({
      status: 'warning',
      used_percent: 75,
      total_bytes: 4096000,
      available_bytes: 1024000,
      used_bytes: 3072000,
      warning_percent: 70,
      block_percent: 95,
    })
  })

  it('rejects new managed storage at the block threshold', async () => {
    const service = createDiskCapacityService({
      targetPath: '/data/tasks',
      exists: () => true,
      dirname: () => '/',
      statfs: async () => ({ blocks: 100n, bavail: 5n, bsize: 1n }),
      thresholds: { warningPercent: 80, blockPercent: 95 },
    })

    await expect(service.assertCanCreate()).rejects.toBeInstanceOf(DiskSpaceInsufficientError)
  })

  it('blocks creation when filesystem capacity cannot be determined', async () => {
    const service = createDiskCapacityService({
      targetPath: '/data/tasks',
      exists: () => true,
      dirname: () => '/',
      statfs: async () => {
        throw new Error('permission denied')
      },
      thresholds: { warningPercent: 80, blockPercent: 95 },
    })

    await expect(service.assertCanCreate()).rejects.toBeInstanceOf(DiskCapacityUnavailableError)
  })

  it('samples the first existing ancestor of a not-yet-created task root', async () => {
    const sampled: string[] = []
    const service = createDiskCapacityService({
      targetPath: '/data/tasks/task-1',
      exists: (path) => path === '/data',
      dirname: (path) => path.slice(0, path.lastIndexOf('/')) || '/',
      statfs: async (path) => {
        sampled.push(path)
        return { blocks: 100n, bavail: 100n, bsize: 1n }
      },
      thresholds: { warningPercent: 80, blockPercent: 95 },
    })

    await service.read()
    expect(sampled).toEqual(['/data'])
  })

  it('runs the Btrfs metadata guard after ordinary capacity passes', async () => {
    const metadataError = new Error('metadata critical')
    const assertAdditionalCanCreate = vi.fn().mockRejectedValue(metadataError)
    const service = createDiskCapacityService({
      targetPath: '/data/tasks',
      exists: () => true,
      dirname: () => '/',
      statfs: async () => ({ blocks: 100n, bavail: 50n, bsize: 1n }),
      thresholds: { warningPercent: 80, blockPercent: 95 },
      assertAdditionalCanCreate,
    })

    await expect(service.assertCanCreate()).rejects.toBe(metadataError)
    expect(assertAdditionalCanCreate).toHaveBeenCalledOnce()
  })
})

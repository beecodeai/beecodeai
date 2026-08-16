import { describe, expect, it } from 'vitest'
import {
  createBtrfsSubvolumeInventoryService,
  parseBtrfsSubvolumePaths,
} from '../../src/resources/btrfs-subvolumes'

describe('Btrfs subvolume inventory', () => {
  it('counts filesystem, task-tree, nested and expired closed task subvolumes', async () => {
    const service = createBtrfsSubvolumeInventoryService({
      tasksRoot: '/home/ubuntu/.beecodeai-v6/tasks',
      resolveLayout: async () => ({ mountTarget: '/home' }),
      listSubvolumes: async () => [
        'ubuntu/.cache',
        'ubuntu/.beecodeai-v6/tasks/1013',
        'ubuntu/.beecodeai-v6/tasks/1013/workdirs/test-cache',
        'ubuntu/.beecodeai-v6/tasks/1014',
      ],
    })

    await expect(service.read(new Set([1014]))).resolves.toEqual({
      status: 'ok',
      total: 4,
      task: 3,
      nested: 1,
      expiredClosed: 1,
    })
  })

  it('returns unavailable instead of retrying a failed listing', async () => {
    let calls = 0
    const service = createBtrfsSubvolumeInventoryService({
      tasksRoot: '/data/tasks',
      resolveLayout: async () => ({ mountTarget: '/data' }),
      listSubvolumes: async () => {
        calls += 1
        throw new Error('timed out')
      },
    })

    await expect(service.read(new Set())).resolves.toEqual({
      status: 'unavailable',
      error: 'timed out',
    })
    expect(calls).toBe(1)
  })

  it('counts every listed child when the tasks root is the mount target', async () => {
    const service = createBtrfsSubvolumeInventoryService({
      tasksRoot: '/data/tasks',
      resolveLayout: async () => ({ mountTarget: '/data/tasks' }),
      listSubvolumes: async () => ['1013', '1013/workdirs/cache', '1014'],
    })

    await expect(service.read(new Set([1014]))).resolves.toEqual({
      status: 'ok',
      total: 3,
      task: 3,
      nested: 1,
      expiredClosed: 1,
    })
  })
})

describe('parseBtrfsSubvolumePaths', () => {
  it('extracts paths without depending on generation columns', () => {
    const output = `ID 1229 gen 840696 top level 257 path ubuntu/.beecodeai-v6/tasks/1013
ID 1300 gen 841000 cgen 840999 parent 1229 top level 1229 otime 2026-01-01 00:00:00 path ubuntu/.beecodeai-v6/tasks/1013/workdirs/cache
`
    expect(parseBtrfsSubvolumePaths(output)).toEqual([
      'ubuntu/.beecodeai-v6/tasks/1013',
      'ubuntu/.beecodeai-v6/tasks/1013/workdirs/cache',
    ])
  })
})

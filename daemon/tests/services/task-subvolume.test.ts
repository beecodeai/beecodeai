import { describe, expect, it, vi } from 'vitest'

describe('task storage backend resolver', () => {
  it('selects Btrfs from the nearest existing ancestor', async () => {
    const { resolveTaskStorageBackend } = await import('../../src/services/task-subvolume.js')
    const exists = vi.fn((path: string) => path === '/data')
    const statfs = vi.fn().mockResolvedValue({ type: 0x9123683en })

    await expect(
      resolveTaskStorageBackend({
        targetPath: '/data/beecodeai/tasks',
        platform: 'linux',
        exists,
        statfs,
      }),
    ).resolves.toBe('btrfs')
    expect(statfs).toHaveBeenCalledWith('/data')
  })

  it('uses directory storage for ext4 without invoking Btrfs', async () => {
    const { resolveTaskStorageBackend } = await import('../../src/services/task-subvolume.js')

    await expect(
      resolveTaskStorageBackend({
        targetPath: '/data/tasks',
        platform: 'linux',
        exists: () => true,
        statfs: vi.fn().mockResolvedValue({ type: 0xef53n }),
      }),
    ).resolves.toBe('directory')
  })
})

describe('task subvolume storage', () => {
  it('creates a missing task root with fixed sudo btrfs argv', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const mkdir = vi.fn().mockResolvedValue(undefined)
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'Create subvolume done\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const lstat = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      .mockResolvedValueOnce({ isDirectory: () => true, isSymbolicLink: () => false })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat,
      mkdir,
      owner: { uid: 1000, gid: 1000 },
    })

    const result = await service.ensure(1001)

    expect(result).toEqual({ kind: 'subvolume', subvolumeId: 4321 })
    expect(mkdir).toHaveBeenCalledWith('/data/tasks', { recursive: true })
    expect(run).toHaveBeenCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'create',
      '/data/tasks/1001',
    ])
    expect(run).toHaveBeenNthCalledWith(2, [
      '-n',
      '/usr/bin/chown',
      '--',
      '1000:1000',
      '/data/tasks/1001',
    ])
    expect(run).toHaveBeenLastCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'show',
      '/data/tasks/1001',
    ])
  })

  it('deletes a subvolume with commit-after and targeted sync', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'Subvolume ID:\t4321\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'Delete subvolume done\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    const result = await service.delete(1001)

    expect(result).toMatchObject({
      kind: 'subvolume',
      subvolumeId: 4321,
      committed: true,
      synced: true,
    })
    expect(run).toHaveBeenNthCalledWith(2, [
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'delete',
      '--commit-after',
      '/data/tasks/1001',
    ])
    expect(run).toHaveBeenNthCalledWith(3, [
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'sync',
      '/data/tasks',
      '4321',
    ])
  })

  it('synchronizes outstanding deletion work when a task root is already missing', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn().mockResolvedValue({ stdout: '', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' })),
    })

    await expect(service.delete(1001)).resolves.toMatchObject({
      kind: 'missing',
      synced: true,
    })
    expect(run).toHaveBeenCalledWith(['-n', '/usr/bin/btrfs', 'subvolume', 'sync', '/data/tasks'])
  })

  it('can defer sync and batch targeted deletion ids once', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'Subvolume ID:\t4321\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'Delete subvolume done\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.delete(1001, { sync: false })).resolves.toMatchObject({
      kind: 'subvolume',
      subvolumeId: 4321,
      committed: true,
      synced: false,
    })
    expect(run).toHaveBeenCalledTimes(2)

    await service.sync([4321, 8765])
    expect(run).toHaveBeenLastCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'sync',
      '/data/tasks',
      '4321',
      '8765',
    ])
  })

  it('surfaces ownership handoff failure after creating a subvolume', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'Create subvolume done\n', stderr: '' })
      .mockRejectedValueOnce(new Error('chown denied'))
      .mockResolvedValueOnce({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      mkdir: vi.fn().mockResolvedValue(undefined),
      lstat: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
        .mockResolvedValueOnce({ isDirectory: () => true, isSymbolicLink: () => false }),
      owner: { uid: 1000, gid: 1000 },
    })

    await expect(service.ensure(1001)).rejects.toThrow('chown denied')
  })

  it('repairs the owner of an existing subvolume before returning it', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
      ownerLstat: vi.fn().mockResolvedValue({
        uid: 0,
        gid: 0,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }),
      owner: { uid: 1000, gid: 1000 },
    } as Parameters<typeof createTaskSubvolumeService>[0])

    await expect(service.ensure(1001)).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenNthCalledWith(2, [
      '-n',
      '/usr/bin/chown',
      '--',
      '1000:1000',
      '/data/tasks/1001',
    ])
  })

  it('does not invoke chown when an existing subvolume already has the daemon owner', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn().mockResolvedValue({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
      ownerLstat: vi.fn().mockResolvedValue({
        uid: 1000,
        gid: 1000,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }),
      owner: { uid: 1000, gid: 1000 },
    })

    await expect(service.ensure(1001)).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('uses an existing directory task root without invoking Btrfs', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const lstat = vi.fn().mockResolvedValue({
      isDirectory: () => true,
      isSymbolicLink: () => false,
    })
    const service = createTaskSubvolumeService({
      backend: 'directory',
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    await expect(service.ensure(1001)).resolves.toEqual({ kind: 'directory' })
    expect(run).not.toHaveBeenCalled()
    expect(lstat).toHaveBeenCalledWith('/data/tasks/1001')
  })

  it('accepts a positive integer Task ID', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn().mockResolvedValue({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect(1001)).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'show',
      '/data/tasks/1001',
    ])
  })

  it('rejects invalid numeric Task IDs before filesystem or sudo access', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const lstat = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    for (const taskId of [0, -1, 1.5, Number.NaN]) {
      await expect(service.inspect(taskId)).rejects.toThrow('Invalid Task id')
    }
    expect(run).not.toHaveBeenCalled()
    expect(lstat).not.toHaveBeenCalled()
  })

  it('only classifies the stable non-subvolume error as legacy', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockRejectedValue({ stderr: 'ERROR: Not a Btrfs subvolume: Invalid argument' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect(1001)).resolves.toEqual({ kind: 'directory' })
  })

  it('surfaces sudo and btrfs errors instead of treating them as legacy', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run: vi.fn().mockRejectedValue(new Error('sudo denied')),
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect(1001)).rejects.toThrow('sudo denied')
  })

  it('rejects a symlink task root before invoking sudo', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => false, isSymbolicLink: () => true }),
    })

    await expect(service.inspect(1001)).rejects.toThrow('symbolic link')
    expect(run).not.toHaveBeenCalled()
  })
})

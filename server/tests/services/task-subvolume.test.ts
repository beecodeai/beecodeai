import { describe, expect, it, vi } from 'vitest'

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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat,
      mkdir,
      owner: { uid: 1000, gid: 1000 },
    })

    const result = await service.ensure('task_1')

    expect(result).toEqual({ kind: 'subvolume', subvolumeId: 4321 })
    expect(mkdir).toHaveBeenCalledWith('/data/tasks', { recursive: true })
    expect(run).toHaveBeenCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'create',
      '/data/tasks/task_1',
    ])
    expect(run).toHaveBeenNthCalledWith(2, [
      '-n',
      '/usr/bin/chown',
      '--',
      '1000:1000',
      '/data/tasks/task_1',
    ])
    expect(run).toHaveBeenLastCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'show',
      '/data/tasks/task_1',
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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    const result = await service.delete('task_1')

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
      '/data/tasks/task_1',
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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' })),
    })

    await expect(service.delete('task_1')).resolves.toMatchObject({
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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.delete('task_1', { sync: false })).resolves.toMatchObject({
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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      mkdir: vi.fn().mockResolvedValue(undefined),
      lstat: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
        .mockResolvedValueOnce({ isDirectory: () => true, isSymbolicLink: () => false }),
      owner: { uid: 1000, gid: 1000 },
    })

    await expect(service.ensure('task_1')).rejects.toThrow('chown denied')
  })

  it('repairs the owner of an existing subvolume before returning it', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
    const service = createTaskSubvolumeService({
      enabled: true,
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

    await expect(service.ensure('task_1')).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenNthCalledWith(2, [
      '-n',
      '/usr/bin/chown',
      '--',
      '1000:1000',
      '/data/tasks/task_1',
    ])
  })

  it('does not invoke chown when an existing subvolume already has the daemon owner', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn().mockResolvedValue({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const service = createTaskSubvolumeService({
      enabled: true,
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

    await expect(service.ensure('task_1')).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('returns disabled without executing sudo or inspecting the filesystem', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const lstat = vi.fn()
    const service = createTaskSubvolumeService({
      enabled: false,
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    await expect(service.ensure('task_1')).resolves.toEqual({ kind: 'disabled' })
    expect(run).not.toHaveBeenCalled()
    expect(lstat).not.toHaveBeenCalled()
  })

  it('accepts task ids allowed by task-paths, including a repository id with dots', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn().mockResolvedValue({ stdout: '\tSubvolume ID: \t4321\n', stderr: '' })
    const service = createTaskSubvolumeService({
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect('repository.with.dots_1')).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run).toHaveBeenCalledWith([
      '-n',
      '/usr/bin/btrfs',
      'subvolume',
      'show',
      '/data/tasks/repository.with.dots_1',
    ])
  })

  it('rejects path traversal task ids before filesystem or sudo access', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const lstat = vi.fn()
    const service = createTaskSubvolumeService({
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    for (const taskId of ['', '.', '..', 'nested/task', 'nested\\task']) {
      await expect(service.inspect(taskId)).rejects.toThrow('invalid task id')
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
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect('task_1')).resolves.toEqual({ kind: 'legacy' })
  })

  it('surfaces sudo and btrfs errors instead of treating them as legacy', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const service = createTaskSubvolumeService({
      enabled: true,
      tasksRoot: '/data/tasks',
      run: vi.fn().mockRejectedValue(new Error('sudo denied')),
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false }),
    })

    await expect(service.inspect('task_1')).rejects.toThrow('sudo denied')
  })

  it('rejects a symlink task root before invoking sudo', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      enabled: true,
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({ isDirectory: () => false, isSymbolicLink: () => true }),
    })

    await expect(service.inspect('task_1')).rejects.toThrow('symbolic link')
    expect(run).not.toHaveBeenCalled()
  })
})

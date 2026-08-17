import { constants } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const BTRFS_MAGIC = 0x9123683en
const directoryStat = { isDirectory: () => true, isSymbolicLink: () => false }
const missingError = () => Object.assign(new Error('missing'), { code: 'ENOENT' })

function resolverOptions(overrides: Record<string, unknown> = {}) {
  return {
    targetPath: '/data/beecodeai/tasks',
    platform: 'linux' as const,
    exists: (path: string) => path === '/data',
    statfs: vi.fn().mockResolvedValue({ type: BTRFS_MAGIC }),
    access: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
    readMountOptions: vi.fn().mockResolvedValue(new Set(['rw', 'user_subvol_rm_allowed'])),
    ...overrides,
  }
}

describe('task storage backend resolver', () => {
  it('selects Btrfs from the nearest existing ancestor when required conditions hold', async () => {
    const { resolveTaskStorageBackend } = await import('../../src/services/task-subvolume.js')
    const options = resolverOptions()

    await expect(resolveTaskStorageBackend(options)).resolves.toBe('btrfs')

    expect(options.statfs).toHaveBeenCalledWith('/data')
    expect(options.readMountOptions).toHaveBeenCalledWith('/data')
    expect(options.mkdir).toHaveBeenCalledWith('/data/beecodeai/tasks', { recursive: true })
    expect(options.access).toHaveBeenNthCalledWith(1, '/usr/bin/btrfs', constants.X_OK)
    expect(options.access).toHaveBeenNthCalledWith(2, '/data/beecodeai/tasks', constants.W_OK)
  })

  it.each([
    ['non-Linux', { platform: 'darwin' }],
    ['ext4', { statfs: vi.fn().mockResolvedValue({ type: 0xef53n }) }],
    ['unreadable filesystem', { statfs: vi.fn().mockRejectedValue(new Error('statfs denied')) }],
    ['missing btrfs tool', { access: vi.fn().mockRejectedValue(new Error('missing tool')) }],
    ['missing mount option', { readMountOptions: vi.fn().mockResolvedValue(new Set(['rw'])) }],
    [
      'unreadable mount options',
      { readMountOptions: vi.fn().mockRejectedValue(new Error('findmnt denied')) },
    ],
    [
      'unwritable tasks root',
      {
        access: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(new Error('read only')),
      },
    ],
  ])('uses directory storage for %s', async (_name, overrides) => {
    const { resolveTaskStorageBackend } = await import('../../src/services/task-subvolume.js')

    await expect(resolveTaskStorageBackend(resolverOptions(overrides))).resolves.toBe('directory')
  })

  it('does not inspect Btrfs capabilities on ext4', async () => {
    const { resolveTaskStorageBackend } = await import('../../src/services/task-subvolume.js')
    const access = vi.fn()
    const mkdir = vi.fn()
    const readMountOptions = vi.fn()

    await expect(
      resolveTaskStorageBackend(
        resolverOptions({
          statfs: vi.fn().mockResolvedValue({ type: 0xef53n }),
          access,
          mkdir,
          readMountOptions,
        }),
      ),
    ).resolves.toBe('directory')

    expect(access).not.toHaveBeenCalled()
    expect(mkdir).not.toHaveBeenCalled()
    expect(readMountOptions).not.toHaveBeenCalled()
  })
})

describe('task subvolume storage', () => {
  it('creates a missing Task subvolume as the daemon user and reads its rootid', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: 'Create subvolume done\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '256\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '4321\n', stderr: '' })
    const lstat = vi.fn().mockRejectedValueOnce(missingError()).mockResolvedValueOnce(directoryStat)
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    await expect(service.ensure(1001)).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
    expect(run.mock.calls).toEqual([
      [['subvolume', 'create', '/data/tasks/1001']],
      [['inspect-internal', 'rootid', '/data/tasks']],
      [['inspect-internal', 'rootid', '/data/tasks/1001']],
    ])
  })

  it('identifies an ordinary directory when it has the parent rootid', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '256\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '256\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue(directoryStat),
    })

    await expect(service.inspect(1001)).resolves.toEqual({ kind: 'directory' })
  })

  it('deletes a subvolume with commit-after and does not sync', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '256\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '4321\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'Delete subvolume done\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue(directoryStat),
    })

    await expect(service.delete(1001)).resolves.toMatchObject({
      kind: 'subvolume',
      subvolumeId: 4321,
      committed: true,
    })
    expect(run).toHaveBeenLastCalledWith([
      'subvolume',
      'delete',
      '--commit-after',
      '/data/tasks/1001',
    ])
    expect(run.mock.calls.flat(2)).not.toContain('sync')
  })

  it('returns missing without invoking Btrfs when the Task root is absent', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockRejectedValue(missingError()),
    })

    await expect(service.delete(1001)).resolves.toMatchObject({ kind: 'missing' })
    expect(run).not.toHaveBeenCalled()
  })

  it('accepts a concurrent creator only after re-inspecting a valid subvolume', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const createFailure = new Error('already exists')
    const run = vi
      .fn()
      .mockRejectedValueOnce(createFailure)
      .mockResolvedValueOnce({ stdout: '256\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '4321\n', stderr: '' })
    const lstat = vi.fn().mockRejectedValueOnce(missingError()).mockResolvedValueOnce(directoryStat)
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat,
    })

    await expect(service.ensure(1001)).resolves.toEqual({
      kind: 'subvolume',
      subvolumeId: 4321,
    })
  })

  it('surfaces a create failure when the target is still missing', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const createFailure = new Error('create denied')
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run: vi.fn().mockRejectedValue(createFailure),
      lstat: vi.fn().mockRejectedValue(missingError()),
    })

    await expect(service.ensure(1001)).rejects.toThrow('create denied')
  })

  it('uses directory storage without invoking Btrfs', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'directory',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue(directoryStat),
    })

    await expect(service.ensure(1001)).resolves.toEqual({ kind: 'directory' })
    await expect(service.delete(1001)).resolves.toMatchObject({ kind: 'directory' })
    expect(run).not.toHaveBeenCalled()
  })

  it('rejects invalid rootids', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run: vi.fn().mockResolvedValue({ stdout: 'not-an-id\n', stderr: '' }),
      lstat: vi.fn().mockResolvedValue(directoryStat),
    })

    await expect(service.inspect(1001)).rejects.toThrow('invalid rootid')
  })

  it('rejects invalid Task IDs before filesystem or Btrfs access', async () => {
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

  it('rejects a symlink Task root before invoking Btrfs', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue({
        isDirectory: () => false,
        isSymbolicLink: () => true,
      }),
    })

    await expect(service.inspect(1001)).rejects.toThrow('symbolic link')
    expect(run).not.toHaveBeenCalled()
  })
})

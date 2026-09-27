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
  it('deletes nested subvolumes deepest first without following symbolic links', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const directories = new Map<string, string[]>([
      ['/data/tasks/1001', ['workdirs', 'outside-link']],
      ['/data/tasks/1001/workdirs', ['nested', 'plain']],
      ['/data/tasks/1001/workdirs/nested', ['child']],
      ['/data/tasks/1001/workdirs/nested/child', []],
      ['/data/tasks/1001/workdirs/plain', []],
    ])
    const stats = new Map<
      string,
      { dev: number; directory: boolean; symbolicLink: boolean; ino: number }
    >([
      ['/data/tasks/1001/workdirs', { dev: 137, directory: true, symbolicLink: false, ino: 900 }],
      [
        '/data/tasks/1001/outside-link',
        { dev: 137, directory: false, symbolicLink: true, ino: 901 },
      ],
      [
        '/data/tasks/1001/workdirs/nested',
        { dev: 138, directory: true, symbolicLink: false, ino: 256 },
      ],
      [
        '/data/tasks/1001/workdirs/plain',
        { dev: 137, directory: true, symbolicLink: false, ino: 902 },
      ],
      [
        '/data/tasks/1001/workdirs/nested/child',
        { dev: 139, directory: true, symbolicLink: false, ino: 256 },
      ],
    ])
    const run = vi.fn().mockResolvedValue({ stdout: 'Delete subvolume done\n', stderr: '' })
    const service = createTaskSubvolumeService({
      backend: 'btrfs',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn(async (path: string) => {
        if (path === '/data/tasks/1001') return { ...directoryStat, dev: 137 }
        const stat = stats.get(path)
        if (!stat) throw missingError()
        return {
          dev: stat.dev,
          ino: stat.ino,
          isDirectory: () => stat.directory,
          isSymbolicLink: () => stat.symbolicLink,
        }
      }),
      readdir: vi.fn(async (path: string) => directories.get(path) ?? []),
    })

    await expect(service.deleteNested(1001)).resolves.toEqual({ deleted: 2 })
    expect(run.mock.calls).toEqual([
      [['subvolume', 'delete', '--commit-after', '/data/tasks/1001/workdirs/nested/child']],
      [['subvolume', 'delete', '--commit-after', '/data/tasks/1001/workdirs/nested']],
    ])
  })

  it('does not scan for nested subvolumes on the directory backend', async () => {
    const { createTaskSubvolumeService } = await import('../../src/services/task-subvolume.js')
    const readdir = vi.fn()
    const run = vi.fn()
    const service = createTaskSubvolumeService({
      backend: 'directory',
      tasksRoot: '/data/tasks',
      run,
      lstat: vi.fn().mockResolvedValue(directoryStat),
      readdir,
    })

    await expect(service.deleteNested(1001)).resolves.toEqual({ deleted: 0 })
    expect(readdir).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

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

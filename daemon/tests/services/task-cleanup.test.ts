import { describe, expect, it, vi } from 'vitest'

function missingError() {
  return Object.assign(new Error('missing'), { code: 'ENOENT' })
}
function directoryStat() {
  return { isDirectory: () => true }
}
function nonDirectoryStat() {
  return { isDirectory: () => false }
}

describe('Task cleanup storage', () => {
  it.each([
    ['subvolume', { kind: 'subvolume', subvolumeId: 42 } as const],
    ['directory', { kind: 'directory' } as const],
  ])('deletes nested subvolumes after the first %s cleanup fails', async (_name, storage) => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const firstFailure = new Error('Directory not empty')
    const deleteTaskStorage = vi
      .fn()
      .mockRejectedValueOnce(firstFailure)
      .mockResolvedValueOnce(undefined)
    const rm = vi.fn().mockRejectedValueOnce(firstFailure).mockResolvedValueOnce(undefined)
    const deleteNestedTaskStorage = vi.fn().mockResolvedValue({ deleted: 2 })
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue(storage),
      deleteTaskStorage,
      deleteNestedTaskStorage,
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm,
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'cleaned' })
    expect(deleteNestedTaskStorage).toHaveBeenCalledWith(1001)
    if (storage.kind === 'subvolume') {
      expect(deleteTaskStorage).toHaveBeenCalledTimes(2)
      expect(rm).not.toHaveBeenCalled()
    } else {
      expect(rm).toHaveBeenCalledTimes(2)
      expect(deleteTaskStorage).not.toHaveBeenCalled()
    }
  })

  it('classifies the original failure when no nested subvolume was found', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const firstFailure = new Error('permission denied')
    const deleteTaskStorage = vi.fn().mockRejectedValue(firstFailure)
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'subvolume', subvolumeId: 42 }),
      deleteTaskStorage,
      deleteNestedTaskStorage: vi.fn().mockResolvedValue({ deleted: 0 }),
      lstat: vi.fn().mockResolvedValue(directoryStat()),
    })

    await expect(service.cleanup(1001)).rejects.toMatchObject({
      name: 'TaskCleanupError',
      reasonCode: 'subvolume-delete-failed',
      rawError: firstFailure,
    })
    expect(deleteTaskStorage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['EPERM', 'permission-denied'],
    ['EACCES', 'permission-denied'],
    ['ENOTEMPTY', 'busy'],
    ['EBUSY', 'busy'],
  ])('classifies errno %s on a directory as %s', async (code, reasonCode) => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const failure = Object.assign(new Error(code), { code })
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm: vi.fn().mockRejectedValue(failure),
    })

    await expect(service.cleanup(1001)).rejects.toMatchObject({
      reasonCode,
      rawError: failure,
    })
  })

  it('recursively removes a directory Task root', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteNestedTaskStorage = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm,
      deleteNestedTaskStorage,
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'cleaned' })
    expect(rm).toHaveBeenCalledWith('/data/tasks/1001', { recursive: true, force: false })
    expect(deleteNestedTaskStorage).not.toHaveBeenCalled()
  })

  it('returns already-cleaned when a directory Task root is absent', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockRejectedValue(missingError()),
      rm,
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'already-cleaned' })
    expect(rm).not.toHaveBeenCalled()
  })

  it.each([
    ['symlink', nonDirectoryStat],
    ['regular file', nonDirectoryStat],
  ])('unlinks a %s Task root without following it or inspecting storage', async (_name, stat) => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const inspect = vi.fn()
    const rm = vi.fn()
    const unlink = vi.fn().mockResolvedValue(undefined)
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect,
      lstat: vi.fn().mockResolvedValue(stat()),
      rm,
      unlink,
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'cleaned' })
    expect(unlink).toHaveBeenCalledWith('/data/tasks/1001')
    expect(inspect).not.toHaveBeenCalled()
    expect(rm).not.toHaveBeenCalled()
  })

  it('deletes a Btrfs Task subvolume after its delete transaction commits', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const removeSubvolume = vi.fn().mockResolvedValue({
      kind: 'subvolume',
      subvolumeId: 42,
      committed: true,
      elapsedMs: 1,
    })
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'subvolume', subvolumeId: 42 }),
      deleteTaskStorage: removeSubvolume,
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm: vi.fn(),
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'cleaned' })
    expect(removeSubvolume).toHaveBeenCalledWith(1001)
  })

  it('removes a legacy directory even when Btrfs storage is configured', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteTaskStorage = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      deleteTaskStorage,
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm,
    })

    await expect(service.cleanup(1001)).resolves.toEqual({ status: 'cleaned' })
    expect(rm).toHaveBeenCalledWith('/data/tasks/1001', { recursive: true, force: false })
    expect(deleteTaskStorage).not.toHaveBeenCalled()
  })

  it('propagates directory and Btrfs deletion failures as classified errors', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const directoryFailure = new Error('directory delete failed')
    const directoryService = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm: vi.fn().mockRejectedValue(directoryFailure),
    })
    const btrfsFailure = new Error('btrfs delete failed')
    const btrfsService = createTaskCleanupService({
      taskRoot: () => '/data/tasks/1001',
      inspect: vi.fn().mockResolvedValue({ kind: 'subvolume', subvolumeId: 42 }),
      deleteTaskStorage: vi.fn().mockRejectedValue(btrfsFailure),
      lstat: vi.fn().mockResolvedValue(directoryStat()),
      rm: vi.fn(),
    })

    await expect(directoryService.cleanup(1001)).rejects.toMatchObject({
      reasonCode: 'unknown',
      rawError: directoryFailure,
    })
    await expect(btrfsService.cleanup(1001)).rejects.toMatchObject({
      reasonCode: 'subvolume-delete-failed',
      rawError: btrfsFailure,
    })
  })
})

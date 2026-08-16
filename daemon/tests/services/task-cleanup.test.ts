import { describe, expect, it, vi } from 'vitest'

function missingError() {
  return Object.assign(new Error('missing'), { code: 'ENOENT' })
}

describe('Task cleanup storage', () => {
  it('recursively removes a directory Task root', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn().mockResolvedValue(undefined)
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockResolvedValue({}),
      rm,
    })

    await expect(service.cleanup('task_1')).resolves.toEqual({ status: 'cleaned' })
    expect(rm).toHaveBeenCalledWith('/data/tasks/task_1', { recursive: true, force: false })
  })

  it('returns already-cleaned when a directory Task root is absent', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockRejectedValue(missingError()),
      rm,
    })

    await expect(service.cleanup('task_1')).resolves.toEqual({ status: 'already-cleaned' })
    expect(rm).not.toHaveBeenCalled()
  })

  it('deletes a Btrfs Task subvolume with its existing commit and sync lifecycle', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const removeSubvolume = vi.fn().mockResolvedValue({
      kind: 'subvolume',
      subvolumeId: 42,
      committed: true,
      synced: true,
      elapsedMs: 1,
    })
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'subvolume', subvolumeId: 42 }),
      deleteTaskStorage: removeSubvolume,
      lstat: vi.fn(),
      rm: vi.fn(),
    })

    await expect(service.cleanup('task_1')).resolves.toEqual({ status: 'cleaned' })
    expect(removeSubvolume).toHaveBeenCalledWith('task_1')
  })

  it('removes a legacy directory even when Btrfs storage is configured', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteTaskStorage = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      deleteTaskStorage,
      lstat: vi.fn(),
      rm,
    })

    await expect(service.cleanup('task_1')).resolves.toEqual({ status: 'cleaned' })
    expect(rm).toHaveBeenCalledWith('/data/tasks/task_1', { recursive: true, force: false })
    expect(deleteTaskStorage).not.toHaveBeenCalled()
  })

  it('does not delete when Btrfs inspection rejects a symlink Task root', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const symlinkError = new Error('task root is a symbolic link')
    const rm = vi.fn()
    const deleteTaskStorage = vi.fn()
    const service = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockRejectedValue(symlinkError),
      deleteTaskStorage,
      lstat: vi.fn(),
      rm,
    })

    await expect(service.cleanup('task_1')).rejects.toThrow(symlinkError)
    expect(rm).not.toHaveBeenCalled()
    expect(deleteTaskStorage).not.toHaveBeenCalled()
  })

  it('propagates directory and Btrfs deletion failures', async () => {
    const { createTaskCleanupService } = await import('../../src/services/task-cleanup.js')
    const directoryFailure = new Error('directory delete failed')
    const directoryService = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'directory' }),
      lstat: vi.fn().mockResolvedValue({}),
      rm: vi.fn().mockRejectedValue(directoryFailure),
    })
    const btrfsFailure = new Error('btrfs delete failed')
    const btrfsService = createTaskCleanupService({
      taskRoot: () => '/data/tasks/task_1',
      inspect: vi.fn().mockResolvedValue({ kind: 'subvolume', subvolumeId: 42 }),
      deleteTaskStorage: vi.fn().mockRejectedValue(btrfsFailure),
      lstat: vi.fn(),
      rm: vi.fn(),
    })

    await expect(directoryService.cleanup('task_1')).rejects.toThrow(directoryFailure)
    await expect(btrfsService.cleanup('task_1')).rejects.toThrow(btrfsFailure)
  })
})

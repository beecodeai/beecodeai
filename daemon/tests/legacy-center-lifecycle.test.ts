import { beforeEach, describe, expect, it, vi } from 'vitest'

const coordinator = vi.hoisted(() => ({ restoreUnfinishedSessions: vi.fn() }))
const fns = vi.hoisted(() => ({
  startAuto: vi.fn(),
  stopAuto: vi.fn(),
  startRecurring: vi.fn(),
  stopRecurring: vi.fn(),
  startTask: vi.fn(),
  stopTask: vi.fn(),
  startUpload: vi.fn(),
  stopUpload: vi.fn(),
}))
vi.mock('../src/services/task-session-coordinator', () => ({
  getTaskSessionCoordinator: () => coordinator,
}))
vi.mock('../src/services/auto-follow-up-scheduler', () => ({
  startAutoFollowUpScheduler: fns.startAuto,
  stopAutoFollowUpScheduler: fns.stopAuto,
}))
vi.mock('../src/services/recurring-scheduler', () => ({
  startRecurringScheduler: fns.startRecurring,
  stopRecurringScheduler: fns.stopRecurring,
}))
vi.mock('../src/services/task-data-cleaner', () => ({
  startTaskDataCleaner: fns.startTask,
  stopTaskDataCleaner: fns.stopTask,
}))
vi.mock('../src/services/upload-cleaner', () => ({
  startUploadCleaner: fns.startUpload,
  stopUploadCleaner: fns.stopUpload,
}))
vi.mock('../src/env-config', () => ({
  getAutoFollowUpIntervalMs: () => 1,
  getAutoFollowUpSchedulerIntervalMs: () => 2,
  getRecurringSchedulerIntervalMs: () => 3,
  getTaskDataCleanupIntervalMs: () => 4,
  isRecurringSchedulerEnabled: () => true,
}))
vi.mock('../src/rpc', () => ({ makeHandlerCtx: (_r: unknown, id: string) => id }))

import { LegacyCenterLifecycle } from '../src/legacy/legacy-center-lifecycle'

describe('LegacyCenterLifecycle', () => {
  beforeEach(() => vi.clearAllMocks())
  it('owns restore, scheduler and cleaner wiring without runtime resources', async () => {
    const lifecycle = new LegacyCenterLifecycle({} as never)
    await lifecycle.restoreSessions()
    lifecycle.startSchedulers()
    lifecycle.startCleaners()
    lifecycle.stopSchedulers()
    lifecycle.stopCleaners()
    expect(coordinator.restoreUnfinishedSessions).toHaveBeenCalledOnce()
    expect(fns.startAuto).toHaveBeenCalledWith('auto-follow-up-scheduler', 2, 1)
    expect(fns.startRecurring).toHaveBeenCalledWith('recurring-scheduler', 3)
    expect(fns.startTask).toHaveBeenCalledWith(4)
    expect(fns.startUpload).toHaveBeenCalledWith(4)
    expect(fns.stopAuto).toHaveBeenCalledOnce()
    expect(fns.stopRecurring).toHaveBeenCalledOnce()
    expect(fns.stopTask).toHaveBeenCalledOnce()
    expect(fns.stopUpload).toHaveBeenCalledOnce()
  })
  it('stops an already-started scheduler when the next scheduler fails', () => {
    fns.startRecurring.mockImplementationOnce(() => {
      throw new Error('recurring failed')
    })
    const lifecycle = new LegacyCenterLifecycle({} as never)
    expect(() => lifecycle.startSchedulers()).toThrow('recurring failed')
    expect(fns.stopAuto).toHaveBeenCalledOnce()
  })

  it('stops an already-started cleaner when the next cleaner fails', () => {
    fns.startUpload.mockImplementationOnce(() => {
      throw new Error('upload cleaner failed')
    })
    const lifecycle = new LegacyCenterLifecycle({} as never)
    expect(() => lifecycle.startCleaners()).toThrow('upload cleaner failed')
    expect(fns.stopTask).toHaveBeenCalledOnce()
  })
})

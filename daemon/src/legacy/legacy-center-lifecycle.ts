import {
  getAutoFollowUpIntervalMs,
  getAutoFollowUpSchedulerIntervalMs,
  getRecurringSchedulerIntervalMs,
  getTaskDataCleanupIntervalMs,
  isRecurringSchedulerEnabled,
} from '../env-config'
import { makeHandlerCtx } from '../rpc'
import {
  startAutoFollowUpScheduler,
  stopAutoFollowUpScheduler,
} from '../services/auto-follow-up-scheduler'
import { startRecurringScheduler, stopRecurringScheduler } from '../services/recurring-scheduler'
import { startTaskDataCleaner, stopTaskDataCleaner } from '../services/task-data-cleaner'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import { startUploadCleaner, stopUploadCleaner } from '../services/upload-cleaner'
import type { SessionRegistry } from '../session/registry'

export class LegacyCenterLifecycle {
  private readonly registry: SessionRegistry

  constructor(registry: SessionRegistry) {
    this.registry = registry
  }

  async restoreSessions(): Promise<void> {
    await getTaskSessionCoordinator(this.registry).restoreUnfinishedSessions()
  }

  startSchedulers(): void {
    startAutoFollowUpScheduler(
      makeHandlerCtx(this.registry, 'auto-follow-up-scheduler'),
      getAutoFollowUpSchedulerIntervalMs(),
      getAutoFollowUpIntervalMs(),
    )
    try {
      if (isRecurringSchedulerEnabled()) {
        startRecurringScheduler(
          makeHandlerCtx(this.registry, 'recurring-scheduler'),
          getRecurringSchedulerIntervalMs(),
        )
      } else {
        console.log(
          '[server] Recurring scheduler disabled (set BEECODEAI_RECURRING_SCHEDULER_ENABLED=1 to enable)',
        )
      }
    } catch (error) {
      stopAutoFollowUpScheduler()
      throw error
    }
  }

  startCleaners(): void {
    const interval = getTaskDataCleanupIntervalMs()
    startTaskDataCleaner(interval)
    try {
      startUploadCleaner(interval)
    } catch (error) {
      stopTaskDataCleaner()
      throw error
    }
  }

  stopSchedulers(): void {
    stopAutoFollowUpScheduler()
    stopRecurringScheduler()
  }

  stopCleaners(): void {
    stopTaskDataCleaner()
    stopUploadCleaner()
  }
}

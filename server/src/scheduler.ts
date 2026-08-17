import { and, eq, isNotNull, lte, ne } from 'drizzle-orm'
import type { CommittedChangePublisher } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { sessions, tasks } from './db/schema.js'
import { triggerRecurringTask } from './recurring-task.js'
import { recordTaskEvent } from './task-events.js'

export interface SchedulerOptions {
  now?: () => number
  wakeTask: (taskId: number) => void | Promise<void>
  enqueueTask: (taskId: number) => void | Promise<void>
  autoFollowUpMs: number
  intervalMs?: number
  committedChanges: CommittedChangePublisher
}

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private running?: Promise<void>

  constructor(
    private readonly db: ServerOrm,
    private readonly options: SchedulerOptions,
  ) {}

  start() {
    if (this.timer || this.stopped) return
    void this.tick().catch((error) => this.logTickError(error))
    this.timer = setInterval(
      () => void this.tick().catch((error) => this.logTickError(error)),
      this.options.intervalMs ?? 30_000,
    )
  }

  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
    await this.running?.catch(() => undefined)
  }

  tick(): Promise<void> {
    if (this.running || this.stopped) return Promise.resolve()
    const running = this.runTick().finally(() => {
      if (this.running === running) delete this.running
    })
    this.running = running
    return running
  }

  private async runTick() {
    await this.recurring()
    await this.autoFollowUp()
  }

  private async recurring() {
    const now = this.now()
    const candidates = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.status, 'open'),
          eq(tasks.isRecurring, true),
          isNotNull(tasks.nextRunAt),
          lte(tasks.nextRunAt, now),
        ),
      )
    for (const { id } of candidates) {
      try {
        const emitted = await this.options.committedChanges.transaction(this.db, (tx, changes) =>
          triggerRecurringTask(tx, changes, id, now, {
            type: 'system',
            id: null,
            taskId: null,
          }),
        )
        if (emitted) await this.options.enqueueTask(id)
      } catch (error) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'scheduler',
            kind: 'recurring',
            taskId: id,
            error: String(error),
          }),
        )
      }
    }
  }

  private async autoFollowUp() {
    const now = this.now()
    const cutoff = now - this.options.autoFollowUpMs
    const candidates = await this.db
      .selectDistinct({ id: tasks.id })
      .from(tasks)
      .innerJoin(
        sessions,
        and(
          eq(sessions.taskId, tasks.id),
          eq(sessions.agentId, tasks.executorAgentId),
          eq(sessions.desiredState, 'active'),
        ),
      )
      .where(
        and(
          eq(tasks.status, 'open'),
          ne(tasks.workflowStage, 'done'),
          eq(tasks.autoFollowUpEnabled, true),
          isNotNull(tasks.executorAgentId),
          isNotNull(tasks.autoFollowUpLastActivityAt),
          lte(tasks.autoFollowUpLastActivityAt, cutoff),
        ),
      )
    for (const { id } of candidates) {
      const emitted = await this.options.committedChanges.transaction(
        this.db,
        async (tx, changes) => {
          const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).for('update')
          if (
            task?.status !== 'open' ||
            task.workflowStage === 'done' ||
            !task.autoFollowUpEnabled ||
            !task.executorAgentId ||
            !task.autoFollowUpLastActivityAt ||
            task.autoFollowUpLastActivityAt > cutoff
          )
            return false
          const [active] = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(
              and(
                eq(sessions.taskId, id),
                eq(sessions.agentId, task.executorAgentId),
                eq(sessions.desiredState, 'active'),
              ),
            )
            .limit(1)
          if (!active) return false
          await recordTaskEvent(
            tx,
            {
              taskId: id,
              type: 'auto_follow_up',
              content: 'Automatic follow-up: please continue this Task.',
              at: now,
            },
            changes,
          )
          return true
        },
      )
      if (emitted) await this.options.wakeTask(id)
    }
  }

  private logTickError(error: unknown) {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'scheduler',
        kind: 'tick',
        error: String(error),
      }),
    )
  }

  private now() {
    return this.options.now?.() ?? Date.now()
  }
}

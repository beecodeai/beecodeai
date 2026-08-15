import type Database from 'better-sqlite3'
import rrule from 'rrule'

const { RRule } = rrule

import { stringArray } from './business-shared.js'
import type { CommittedChangePublisher } from './committed-changes.js'
import { planSessionTarget } from './session-planner.js'
import { recordTaskEvent } from './task-events.js'

export interface SchedulerOptions {
  now?: () => number
  wakeTask: (taskId: string) => void
  autoFollowUpMs: number
  intervalMs?: number
  committedChanges?: CommittedChangePublisher
}
export class Scheduler {
  private running = false
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  constructor(
    private readonly db: Database.Database,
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
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 1))
  }
  async tick() {
    if (this.running || this.stopped) return
    this.running = true
    try {
      this.runAndPublish(() => this.recurring())
      this.runAndPublish(() => this.autoFollowUp())
    } finally {
      this.running = false
    }
  }
  private recurring() {
    const now = this.now()
    const ids = this.db
      .prepare(
        "SELECT id FROM tasks WHERE status='open' AND isRecurring=1 AND nextRunAt IS NOT NULL AND nextRunAt<=?",
      )
      .all(now) as Array<{ id: string }>
    for (const { id } of ids) {
      let emitted = false
      try {
        this.db.transaction(() => {
          const task = this.db
            .prepare(
              "SELECT * FROM tasks WHERE id=? AND status='open' AND isRecurring=1 AND nextRunAt IS NOT NULL AND nextRunAt<=?",
            )
            .get(id, now) as Record<string, unknown> | undefined
          if (!task) return
          if (!task.recurrenceRule || task.dtstart === null)
            throw new Error(`Invalid recurring configuration for ${id}`)
          const rule = new RRule({
            ...RRule.parseString(String(task.recurrenceRule)),
            dtstart: new Date(Number(task.dtstart)),
          })
          const next = rule.after(new Date(now), false)?.getTime() ?? null
          const busy = Boolean(
            this.db
              .prepare(
                "SELECT 1 FROM sessions WHERE taskId=? AND desiredState='active' AND lastStatus IN ('preparing','turn_running') LIMIT 1",
              )
              .get(id),
          )
          if (!busy) {
            const members = stringArray(task.recurringAgentIds)
            this.db
              .prepare(
                "UPDATE tasks SET agentIds=?,pausedAgentIds='[]',nextRunAt=?,updatedAt=? WHERE id=?",
              )
              .run(JSON.stringify(members), next, now, id)
            recordTaskEvent(this.db, {
              taskId: id,
              type: 'task_triggered',
              author: { type: 'system', id: null, taskId: null },
              at: now,
            })
            planSessionTarget(this.db, id, now)
            emitted = true
          } else
            this.db
              .prepare('UPDATE tasks SET nextRunAt=?,updatedAt=? WHERE id=?')
              .run(next, now, id)
        })()
        if (emitted) this.options.wakeTask(id)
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
  private autoFollowUp() {
    const now = this.now(),
      cutoff = now - this.options.autoFollowUpMs
    const ids = this.db
      .prepare(
        `SELECT id FROM tasks WHERE status='open' AND workflowStage!='done' AND autoFollowUpEnabled=1 AND executorAgentId IS NOT NULL AND autoFollowUpLastActivityAt IS NOT NULL AND autoFollowUpLastActivityAt<=? AND EXISTS(SELECT 1 FROM sessions WHERE taskId=tasks.id AND agentId=tasks.executorAgentId AND desiredState='active')`,
      )
      .all(cutoff) as Array<{ id: string }>
    for (const { id } of ids) {
      let emitted = false
      this.db.transaction(() => {
        const row = this.db
          .prepare(
            `SELECT autoFollowUpLastActivityAt FROM tasks WHERE id=? AND status='open' AND workflowStage!='done' AND autoFollowUpEnabled=1 AND executorAgentId IS NOT NULL AND EXISTS(SELECT 1 FROM sessions WHERE taskId=tasks.id AND agentId=tasks.executorAgentId AND desiredState='active')`,
          )
          .get(id) as { autoFollowUpLastActivityAt: number | null } | undefined
        if (!row?.autoFollowUpLastActivityAt || row.autoFollowUpLastActivityAt > cutoff) return
        recordTaskEvent(this.db, {
          taskId: id,
          type: 'auto_follow_up',
          content: 'Automatic follow-up: please continue this Task.',
          at: now,
        })
        emitted = true
      })()
      if (emitted) this.options.wakeTask(id)
    }
  }
  private runAndPublish(run: () => void) {
    const before = this.options.committedChanges?.capture()
    try {
      run()
    } finally {
      if (before) this.options.committedChanges?.publish(before)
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

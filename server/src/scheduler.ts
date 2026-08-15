import type Database from 'better-sqlite3'
import rrule from 'rrule'

const { RRule } = rrule

import { stringArray } from './business-shared.js'
import type { CommittedChangePublisher } from './committed-changes.js'
import { planSessionTarget } from './session-planner.js'
import { appendEvent } from './task-events.js'

export interface SchedulerOptions {
  now?: () => number
  wakeTask: (taskId: string) => void
  autoFollowUpMs: number
  replyReminderMs: number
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
      this.runAndPublish(() => this.replyReminders())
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
                "UPDATE tasks SET agentIds=?,pausedAgentIds='[]',lastTriggeredAt=?,nextRunAt=?,updatedAt=? WHERE id=?",
              )
              .run(JSON.stringify(members), now, next, now, id)
            appendEvent(this.db, {
              taskId: id,
              type: 'task_triggered',
              payload: {},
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
        `SELECT id FROM tasks WHERE status='open' AND workflowStage!='done' AND autoFollowUpEnabled=1 AND executorAgentId IS NOT NULL AND autoFollowUpLastActivityAt IS NOT NULL AND autoFollowUpLastActivityAt<=? AND EXISTS(SELECT 1 FROM sessions WHERE taskId=tasks.id AND agentId=tasks.executorAgentId AND desiredState='active') AND NOT EXISTS(SELECT 1 FROM taskEvents followUp WHERE followUp.taskId=tasks.id AND followUp.type='comment' AND json_extract(followUp.payload,'$.kind')='auto_follow_up' AND followUp.id>COALESCE((SELECT MAX(activity.id) FROM taskEvents activity WHERE activity.taskId=tasks.id AND activity.authorType!='system' AND activity.type IN ('comment','workflow_action','agents_updated','task_closed','task_reopened')),0))`,
      )
      .all(cutoff) as Array<{ id: string }>
    for (const { id } of ids) {
      let emitted = false
      this.db.transaction(() => {
        const row = this.db
          .prepare(
            `SELECT autoFollowUpLastActivityAt FROM tasks WHERE id=? AND status='open' AND workflowStage!='done' AND autoFollowUpEnabled=1 AND executorAgentId IS NOT NULL AND EXISTS(SELECT 1 FROM sessions WHERE taskId=tasks.id AND agentId=tasks.executorAgentId AND desiredState='active') AND NOT EXISTS(SELECT 1 FROM taskEvents followUp WHERE followUp.taskId=tasks.id AND followUp.type='comment' AND json_extract(followUp.payload,'$.kind')='auto_follow_up' AND followUp.id>COALESCE((SELECT MAX(activity.id) FROM taskEvents activity WHERE activity.taskId=tasks.id AND activity.authorType!='system' AND activity.type IN ('comment','workflow_action','agents_updated','task_closed','task_reopened')),0))`,
          )
          .get(id) as { autoFollowUpLastActivityAt: number | null } | undefined
        if (!row?.autoFollowUpLastActivityAt || row.autoFollowUpLastActivityAt > cutoff) return
        appendEvent(this.db, {
          taskId: id,
          type: 'comment',
          payload: {
            kind: 'auto_follow_up',
            content: 'Automatic follow-up: please continue this Task.',
          },
          author: { type: 'system', id: null, taskId: null },
          at: now,
        })
        emitted = true
      })()
      if (emitted) this.options.wakeTask(id)
    }
  }
  private replyReminders() {
    const now = this.now(),
      cutoff = now - this.options.replyReminderMs
    const tasks = this.db
      .prepare(
        "SELECT id,agentIds FROM tasks WHERE status='open' AND EXISTS(SELECT 1 FROM sessions WHERE taskId=tasks.id AND desiredState='active')",
      )
      .all() as Array<{ id: string; agentIds: string }>
    for (const task of tasks) {
      try {
        const agents = stringArray(task.agentIds)
        for (const agentId of agents) {
          const events = this.db
            .prepare(
              "SELECT id,authorId,authorType,createdAt,payload FROM taskEvents WHERE taskId=? AND type='comment' ORDER BY id",
            )
            .all(task.id) as Array<Record<string, unknown>>
          let lastReply = 0,
            pending: Record<string, unknown> | undefined,
            remindedPendingId = 0
          for (const event of events) {
            let payload: Record<string, unknown>
            try {
              payload = JSON.parse(String(event.payload))
            } catch {
              throw new Error(`Invalid Event payload for ${task.id}`)
            }
            const content = typeof payload.content === 'string' ? payload.content.trim() : ''
            if (event.authorType === 'agent' && event.authorId === agentId && content) {
              lastReply = Number(event.id)
              pending = undefined
            } else if (payload.kind === 'reply_reminder' && payload.agentId === agentId)
              remindedPendingId = Number(payload.pendingEventId ?? 0)
            else if (
              event.authorType !== 'system' &&
              content &&
              Number(event.id) > lastReply &&
              Number(event.createdAt) <= cutoff
            ) {
              const strong =
                agents.length === 1 ||
                content.includes(`@${agentId}`) ||
                content.includes(`mention://agent/${agentId}`)
              if (strong || !pending) pending = { ...event, strength: strong ? 'strong' : 'soft' }
            }
          }
          if (!pending || Number(pending.id) <= remindedPendingId) continue
          const active = this.db
            .prepare(
              "SELECT 1 FROM sessions WHERE taskId=? AND agentId=? AND desiredState='active'",
            )
            .get(task.id, agentId)
          if (!active) continue
          let emitted = false
          this.db.transaction(() => {
            const exists = this.db
              .prepare(
                "SELECT 1 FROM taskEvents WHERE taskId=? AND type='comment' AND json_extract(payload,'$.kind')='reply_reminder' AND json_extract(payload,'$.agentId')=? AND json_extract(payload,'$.pendingEventId')=?",
              )
              .get(task.id, agentId, pending?.id)
            if (exists) return
            appendEvent(this.db, {
              taskId: task.id,
              type: 'comment',
              payload: {
                kind: 'reply_reminder',
                agentId: agentId,
                pendingEventId: pending?.id,
                strength: pending?.strength,
                content:
                  pending?.strength === 'strong'
                    ? `@${agentId} please reply to the pending comment.`
                    : `@${agentId} consider replying to the pending comment.`,
              },
              author: { type: 'system', id: null, taskId: null },
              at: now,
            })
            emitted = true
          })()
          if (emitted) this.options.wakeTask(task.id)
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'scheduler',
            kind: 'reply_reminder',
            taskId: task.id,
            error: String(error),
          }),
        )
      }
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

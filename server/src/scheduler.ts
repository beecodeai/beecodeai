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
        "SELECT id FROM tasks WHERE status='open' AND is_recurring=1 AND next_run_at IS NOT NULL AND next_run_at<=?",
      )
      .all(now) as Array<{ id: string }>
    for (const { id } of ids) {
      let emitted = false
      try {
        this.db.transaction(() => {
          const task = this.db
            .prepare(
              "SELECT * FROM tasks WHERE id=? AND status='open' AND is_recurring=1 AND next_run_at IS NOT NULL AND next_run_at<=?",
            )
            .get(id, now) as Record<string, unknown> | undefined
          if (!task) return
          if (!task.recurrence_rule || task.dtstart === null)
            throw new Error(`Invalid recurring configuration for ${id}`)
          const rule = new RRule({
            ...RRule.parseString(String(task.recurrence_rule)),
            dtstart: new Date(Number(task.dtstart)),
          })
          const next = rule.after(new Date(now), false)?.getTime() ?? null
          const busy = Boolean(
            this.db
              .prepare(
                "SELECT 1 FROM sessions WHERE task_id=? AND desired_state='active' AND last_status IN ('preparing','turn_running') LIMIT 1",
              )
              .get(id),
          )
          if (!busy) {
            const members = stringArray(task.recurring_agent_ids)
            this.db
              .prepare(
                "UPDATE tasks SET agent_ids=?,paused_agent_ids='[]',last_triggered_at=?,next_run_at=?,updated_at=? WHERE id=?",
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
              .prepare('UPDATE tasks SET next_run_at=?,updated_at=? WHERE id=?')
              .run(next, now, id)
        })()
        if (emitted) this.options.wakeTask(id)
      } catch (error) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'scheduler',
            kind: 'recurring',
            task_id: id,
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
        `SELECT id FROM tasks WHERE status='open' AND workflow_stage!='done' AND auto_follow_up_enabled=1 AND executor_agent_id IS NOT NULL AND auto_follow_up_last_activity_at IS NOT NULL AND auto_follow_up_last_activity_at<=? AND EXISTS(SELECT 1 FROM sessions WHERE task_id=tasks.id AND agent_id=tasks.executor_agent_id AND desired_state='active')`,
      )
      .all(cutoff) as Array<{ id: string }>
    for (const { id } of ids) {
      let emitted = false
      this.db.transaction(() => {
        const row = this.db
          .prepare(
            `SELECT auto_follow_up_last_activity_at FROM tasks WHERE id=? AND status='open' AND workflow_stage!='done' AND auto_follow_up_enabled=1 AND executor_agent_id IS NOT NULL AND EXISTS(SELECT 1 FROM sessions WHERE task_id=tasks.id AND agent_id=tasks.executor_agent_id AND desired_state='active')`,
          )
          .get(id) as { auto_follow_up_last_activity_at: number | null } | undefined
        if (!row?.auto_follow_up_last_activity_at || row.auto_follow_up_last_activity_at > cutoff)
          return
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
        this.db
          .prepare('UPDATE tasks SET auto_follow_up_last_activity_at=?,updated_at=? WHERE id=?')
          .run(now, now, id)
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
        "SELECT id,agent_ids FROM tasks WHERE status='open' AND EXISTS(SELECT 1 FROM sessions WHERE task_id=tasks.id AND desired_state='active')",
      )
      .all() as Array<{ id: string; agent_ids: string }>
    for (const task of tasks) {
      try {
        const agents = stringArray(task.agent_ids)
        for (const agentId of agents) {
          const events = this.db
            .prepare(
              "SELECT id,author_id,author_type,created_at,payload FROM task_events WHERE task_id=? AND type='comment' ORDER BY id",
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
            if (event.author_type === 'agent' && event.author_id === agentId && content) {
              lastReply = Number(event.id)
              pending = undefined
            } else if (payload.kind === 'reply_reminder' && payload.agent_id === agentId)
              remindedPendingId = Number(payload.pending_event_id ?? 0)
            else if (
              event.author_type !== 'system' &&
              content &&
              Number(event.id) > lastReply &&
              Number(event.created_at) <= cutoff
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
              "SELECT 1 FROM sessions WHERE task_id=? AND agent_id=? AND desired_state='active'",
            )
            .get(task.id, agentId)
          if (!active) continue
          let emitted = false
          this.db.transaction(() => {
            const exists = this.db
              .prepare(
                "SELECT 1 FROM task_events WHERE task_id=? AND type='comment' AND json_extract(payload,'$.kind')='reply_reminder' AND json_extract(payload,'$.agent_id')=? AND json_extract(payload,'$.pending_event_id')=?",
              )
              .get(task.id, agentId, pending?.id)
            if (exists) return
            appendEvent(this.db, {
              taskId: task.id,
              type: 'comment',
              payload: {
                kind: 'reply_reminder',
                agent_id: agentId,
                pending_event_id: pending?.id,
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
            task_id: task.id,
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

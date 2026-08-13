import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  stringArray as arr,
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  strict,
  taskRow as task,
} from './business-shared.js'
import { recurringCursor } from './recurrence.js'
import { closeTaskAndChainRecurring } from './recurring-task.js'
import { ensureRequestAuthorNotSpoofed, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { type Author, appendEvent as append } from './task-events.js'

const workflow: Record<
  string,
  { from: string[]; to: string; actor: 'human' | 'executor' | 'reviewer' | 'human-or-reviewer' }
> = {
  propose: { from: ['discussing', 'proposed'], to: 'proposed', actor: 'reviewer' },
  'approve-proposal': { from: ['proposed'], to: 'developing', actor: 'human' },
  'request-review': { from: ['developing'], to: 'reviewing', actor: 'executor' },
  'request-changes': { from: ['reviewing'], to: 'developing', actor: 'reviewer' },
  'approve-for-acceptance': {
    from: ['reviewing', 'acceptance'],
    to: 'acceptance',
    actor: 'reviewer',
  },
  reject: { from: ['acceptance'], to: 'developing', actor: 'human-or-reviewer' },
  accept: { from: ['acceptance'], to: 'done', actor: 'human' },
  rediscuss: {
    from: ['proposed', 'developing', 'reviewing', 'acceptance', 'done'],
    to: 'discussing',
    actor: 'human-or-reviewer',
  },
  end: {
    from: ['discussing', 'proposed', 'developing', 'reviewing', 'acceptance'],
    to: 'done',
    actor: 'human',
  },
}
export function applyWorkflow(
  db: Database.Database,
  taskId: string,
  action: string,
  content: string,
  a: Author,
) {
  const t = get(db, 'tasks', taskId) as Record<string, unknown>
  const rule = workflow[action]
  if (!rule?.from.includes(t.workflow_stage as string))
    throw new RpcError('InvalidWorkflowTransition', 'Invalid workflow transition')
  const ok =
    a.type === 'human'
      ? ['human', 'human-or-reviewer'].includes(rule.actor)
      : rule.actor === 'executor'
        ? a.id === t.executor_agent_id
        : rule.actor === 'reviewer' || rule.actor === 'human-or-reviewer'
          ? a.id === t.reviewer_agent_id
          : false
  if (!ok) throw new RpcError('PermissionDenied', 'Workflow permission denied')
  db.prepare('UPDATE tasks SET workflow_stage=? WHERE id=?').run(rule.to, taskId)
  const eventId = append(db, {
    taskId,
    type: 'workflow_action',
    payload: { workflow_action: action, old_stage: t.workflow_stage, new_stage: rule.to, content },
    author: a,
  })
  return eventId
}

const taskUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        id: z.string(),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        is_recurring: z.boolean().optional(),
        recurrence_rule: z.string().nullable().optional(),
        dtstart: z.number().int().nullable().optional(),
        recurring_agent_ids: z.array(z.string()).optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  const current = get(db, 'tasks', p.id)
  if (!current) nf('task', p.id)
  const recurring = p.is_recurring ?? Boolean(current.is_recurring)
  const recurrenceRule =
    p.recurrence_rule === undefined ? (current.recurrence_rule as string | null) : p.recurrence_rule
  const dtstart = p.dtstart === undefined ? (current.dtstart as number | null) : p.dtstart
  const nextRunAt = recurringCursor({ enabled: recurring, recurrenceRule, dtstart })
  const keys = ['title', 'description', 'recurrence_rule', 'dtstart'] as const,
    sets: string[] = [],
    vals: unknown[] = []
  for (const k of keys)
    if (p[k] !== undefined) {
      sets.push(`${k}=?`)
      vals.push(p[k])
    }
  if (p.is_recurring !== undefined) {
    sets.push('is_recurring=?')
    vals.push(p.is_recurring ? 1 : 0)
  }
  if (p.recurring_agent_ids) {
    sets.push('recurring_agent_ids=?')
    vals.push(JSON.stringify([...new Set(p.recurring_agent_ids)]))
  }
  sets.push('next_run_at=?', 'updated_at=?')
  vals.push(nextRunAt, stamp(), p.id)
  db.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE id=?`).run(...vals)
  ctx.deps.coordinator.wakeTask(p.id)
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}
const taskAuto: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), enabled: z.boolean() }), raw),
    db = sql(ctx)
  if (!get(db, 'tasks', p.id)) nf('task', p.id)
  db.prepare(
    'UPDATE tasks SET auto_follow_up_enabled=?,auto_follow_up_last_activity_at=?,updated_at=? WHERE id=?',
  ).run(p.enabled ? 1 : 0, stamp(), stamp(), p.id)
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}
const taskLifecycle =
  (kind: 'close' | 'reopen'): RpcHandler =>
  async (ctx, raw) => {
    const p = parse(strict({ id: z.string() }), raw),
      db = sql(ctx)
    if (!get(db, 'tasks', p.id)) nf('task', p.id)
    const a = resolveRequestAuthor(ctx)
    ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, a)
    if (kind === 'close') closeTaskAndChainRecurring(db, p.id, stamp(), a)
    else
      db.transaction(() => {
        const at = stamp()
        db.prepare("UPDATE tasks SET status='open',closed_at=NULL,updated_at=? WHERE id=?").run(
          at,
          p.id,
        )
        append(db, { taskId: p.id, type: 'task_reopened', payload: {}, author: a, at })
        planSessionTarget(db, p.id, at)
      })()
    ctx.deps.coordinator.enqueueTask(p.id)
    return task(get(db, 'tasks', p.id) as Record<string, unknown>)
  }
const taskLink: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), related_id: z.string() }), raw),
    db = sql(ctx)
  for (const id of [p.id, p.related_id]) if (!get(db, 'tasks', id)) nf('task', id)
  db.transaction(() => {
    for (const [a, b] of [
      [p.id, p.related_id],
      [p.related_id, p.id],
    ] as Array<[string, string]>) {
      const t = get(db, 'tasks', a) as Record<string, unknown>
      const links = arr(t.related_ids)
      if (!links.includes(b)) {
        links.push(b)
        db.prepare('UPDATE tasks SET related_ids=? WHERE id=?').run(JSON.stringify(links), a)
        append(db, {
          taskId: a,
          type: 'tasks_linked',
          payload: { related_task_id: b },
          author: { type: 'system', id: null, taskId: null },
        })
      }
    }
  })()
  ctx.deps.coordinator.wakeTask(p.id)
  ctx.deps.coordinator.wakeTask(p.related_id)
  return { linked: true }
}
const taskTrigger: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw),
    db = sql(ctx),
    t = get(db, 'tasks', p.id)
  if (!t) nf('task', p.id)
  if (!t.is_recurring) throw new RpcError('InvalidParams', 'Task is not recurring')
  const a = resolveRequestAuthor(ctx)
  append(db, { taskId: p.id, type: 'task_triggered', payload: {}, author: a })
  db.prepare('UPDATE tasks SET last_triggered_at=?,updated_at=? WHERE id=?').run(
    stamp(),
    stamp(),
    p.id,
  )
  ctx.deps.coordinator.wakeTask(p.id)
  return task(get(db, 'tasks', p.id) as Record<string, unknown>)
}

export interface BinaryResult {
  kind: 'binary'
  bytes: Buffer
  filename: string
  mediaType: string
}
export function registerWorkflowRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'task/update': taskUpdate,
    'task/setAutoFollowUp': taskAuto,
    'task/close': taskLifecycle('close'),
    'task/reopen': taskLifecycle('reopen'),
    'task/link': taskLink,
    'task/trigger': taskTrigger,
  }))
    register(method, handler)
}

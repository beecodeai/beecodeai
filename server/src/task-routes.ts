import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  uuid as id,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  strict,
  taskRow,
} from './business-shared.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { recurringCursor } from './recurrence.js'
import { ensureRequestAuthorNotSpoofed, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { appendEvent as append } from './task-events.js'

const taskCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      repo_id: z.string(),
      title: z.string().trim().min(1),
      description: z.string().optional(),
      is_recurring: z.boolean().optional(),
      recurrence_rule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurring_agent_ids: z.array(z.string()).optional(),
      author_type: z.string().optional(),
      author_id: z.string().nullable().optional(),
      author_task_id: z.string().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  const requestAuthor = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, requestAuthor)
  if (!getRow(sqlite, 'repos', p.repo_id)) objectNotFound('repo', p.repo_id)
  const taskId = id('task')
  const time = now()
  const nextRunAt = recurringCursor({
    enabled: p.is_recurring ?? false,
    recurrenceRule: p.recurrence_rule ?? null,
    dtstart: p.dtstart ?? null,
  })
  const tx = sqlite.transaction(() => {
    const num = (
      sqlite
        .prepare('SELECT COALESCE(MAX(num),0)+1 AS n FROM tasks WHERE repo_id=?')
        .get(p.repo_id) as { n: number }
    ).n
    sqlite
      .prepare(
        `INSERT INTO tasks(id,num,repo_id,title,description,status,created_at,updated_at,is_recurring,recurrence_rule,dtstart,recurring_agent_ids,next_run_at) VALUES(?,?,?,?,?,'open',?,?,?,?,?,?,?)`,
      )
      .run(
        taskId,
        num,
        p.repo_id,
        p.title,
        p.description ?? '',
        time,
        time,
        p.is_recurring ? 1 : 0,
        p.recurrence_rule ?? null,
        p.dtstart ?? null,
        JSON.stringify(p.recurring_agent_ids ?? []),
        nextRunAt,
      )
    append(sqlite, {
      taskId: taskId,
      type: 'task_created',
      payload: { title: p.title, repo_id: p.repo_id },
      author: requestAuthor,
    })
  })
  tx()
  ctx.deps.coordinator.wakeTask(taskId)
  return taskRow(getRow(sqlite, 'tasks', taskId) as Record<string, unknown>)
}
export const taskGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'tasks', p.id)
  if (!r) objectNotFound('task', p.id)
  return taskRow(r)
}
const taskList: RpcHandler = async (ctx, raw) => {
  parse(
    strict({ repo_id: z.string().optional(), status: z.enum(['open', 'closed']).optional() }),
    raw,
  )
  const p = raw as { repo_id?: string; status?: string }
  let q = 'SELECT * FROM tasks WHERE 1=1'
  const vals: string[] = []
  if (p.repo_id) {
    q += ' AND repo_id=?'
    vals.push(p.repo_id)
  }
  if (p.status) {
    q += ' AND status=?'
    vals.push(p.status)
  }
  return {
    tasks: db(ctx)
      .prepare(`${q} ORDER BY created_at,id`)
      .all(...vals)
      .map((r) => taskRow(r as Record<string, unknown>)),
  }
}
const taskEvents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      task_id: z.string(),
      after_event_id: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    raw,
  )
  if (!getRow(db(ctx), 'tasks', p.task_id)) objectNotFound('task', p.task_id)
  const rows = db(ctx)
    .prepare('SELECT * FROM task_events WHERE task_id=? AND id>? ORDER BY id LIMIT ?')
    .all(p.task_id, p.after_event_id ?? 0, p.limit ?? 100) as Record<string, unknown>[]
  return {
    events: enrichPullRequestLinks(
      db(ctx),
      rows.map((r) => ({
        ...r,
        ...(JSON.parse(r.payload as string) as object),
        payload: undefined,
      })),
    ),
  }
}
type Change = {
  action: 'assign_agent' | 'pause_agent' | 'resume_agent' | 'remove_agent' | 'assign_role'
  agent_id?: string
  role?: 'executor' | 'reviewer'
  to_agent_id?: string
}
const updateAgents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      changes: z
        .array(
          z
            .object({
              action: z.enum([
                'assign_agent',
                'pause_agent',
                'resume_agent',
                'remove_agent',
                'assign_role',
              ]),
              agent_id: z.string().optional(),
              role: z.enum(['executor', 'reviewer']).optional(),
              to_agent_id: z.string().optional(),
            })
            .strict(),
        )
        .min(1),
    }),
    raw,
  ) as { id: string; changes: Change[] }
  const sqlite = db(ctx)
  const requestAuthor = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, requestAuthor)
  const tx = sqlite.transaction(() => {
    const taskRaw = getRow(sqlite, 'tasks', p.id)
    if (!taskRaw) objectNotFound('task', p.id)
    const task = taskRow(taskRaw) as Record<string, unknown> & ReturnType<typeof taskRow>
    const active = [...(task.agent_ids as string[])],
      paused = [...(task.paused_agent_ids as string[])]
    let executor = task.executor_agent_id as string | null,
      reviewer = task.reviewer_agent_id as string | null
    const repo = getRow(sqlite, 'repos', task.repo_id as string) as Record<string, unknown>
    for (const change of p.changes) {
      const aid = change.agent_id ?? change.to_agent_id
      if (!aid) throw new RpcError('InvalidParams', 'Agent change requires agent id')
      const agent = getRow(sqlite, 'agents', aid)
      if (!agent) objectNotFound('agent', aid)
      assertComputer(sqlite, agent.computer_id as string)
      if (repo.repo_type === 'local_path' && agent.computer_id !== repo.computer_id)
        throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
          repo_id: repo.id,
          repo_computer_id: repo.computer_id,
          agent_id: aid,
          agent_computer_id: agent.computer_id,
        })
      if (change.action === 'assign_agent') {
        if (!active.includes(aid)) active.push(aid)
        const i = paused.indexOf(aid)
        if (i >= 0) paused.splice(i, 1)
      } else if (change.action === 'pause_agent') {
        const i = active.indexOf(aid)
        if (i >= 0) active.splice(i, 1)
        if (!paused.includes(aid)) paused.push(aid)
      } else if (change.action === 'resume_agent') {
        const i = paused.indexOf(aid)
        if (i >= 0) paused.splice(i, 1)
        if (!active.includes(aid)) active.push(aid)
      } else if (change.action === 'remove_agent') {
        for (const list of [active, paused]) {
          const i = list.indexOf(aid)
          if (i >= 0) list.splice(i, 1)
        }
        if (executor === aid) executor = null
        if (reviewer === aid) reviewer = null
      } else {
        if (!active.includes(aid))
          throw new RpcError('InvalidParams', 'Role target must be active member')
        if (change.role === 'executor') executor = aid
        else reviewer = aid
      }
    }
    sqlite
      .prepare(
        'UPDATE tasks SET agent_ids=?,paused_agent_ids=?,executor_agent_id=?,reviewer_agent_id=? WHERE id=?',
      )
      .run(JSON.stringify(active), JSON.stringify(paused), executor, reviewer, p.id)
    append(sqlite, { taskId: p.id, type: 'agents_updated', payload: { changes: p.changes } })
    planSessionTarget(sqlite, p.id, now(), { endReason: 'agent_paused' })
  })
  tx()
  ctx.deps.coordinator.enqueueTask(p.id)
  return taskGet(ctx, { id: p.id })
}

export function registerTaskRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'task/create': taskCreate,
    'task/list': taskList,
    'task/get': taskGet,
    'task/getEvents': taskEvents,
    'task/updateAgents': updateAgents,
  }))
    register(method, handler)
}

import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import {
  assertComputer,
  sql as db,
  getRow,
  uuid as id,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  taskRow,
} from './business-shared.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { recurringCursor } from './recurrence.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { appendEvent as append } from './task-events.js'

const taskCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      repoId: z.string(),
      title: z.string().trim().min(1),
      description: z.string().optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      recurringAgentIds: z.array(z.string()).optional(),
      authorType: z.string().optional(),
      authorId: z.string().nullable().optional(),
      authorTaskId: z.string().nullable().optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  const requestAuthor = resolveRequestAuthor(ctx)
  const repo = getRow(sqlite, 'repos', p.repoId)
  if (!repo || repo.repoType === 'systemTest') objectNotFound('repo', p.repoId)
  const taskId = id('task')
  const time = now()
  const description = p.description ?? ''
  const mentions = extractMentions(description)
  const attachmentIds = [...extractAttachmentRefs(description)].map(
    (ref) => parseAttachmentRef(ref).id,
  )
  const nextRunAt = recurringCursor({
    enabled: p.isRecurring ?? false,
    recurrenceRule: p.recurrenceRule ?? null,
    dtstart: p.dtstart ?? null,
  })
  const tx = sqlite.transaction(() => {
    const num = (
      sqlite
        .prepare('SELECT COALESCE(MAX(num),0)+1 AS n FROM tasks WHERE repoId=?')
        .get(p.repoId) as { n: number }
    ).n
    sqlite
      .prepare(
        `INSERT INTO tasks(id,num,repoId,title,description,status,createdAt,updatedAt,isRecurring,recurrenceRule,dtstart,recurringAgentIds,nextRunAt,credentialIds,referencedRepoIds) VALUES(?,?,?,?,?,'open',?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        taskId,
        num,
        p.repoId,
        p.title,
        description,
        time,
        time,
        p.isRecurring ? 1 : 0,
        p.recurrenceRule ?? null,
        p.dtstart ?? null,
        JSON.stringify(p.recurringAgentIds ?? []),
        nextRunAt,
        JSON.stringify(mentions.credentialIds),
        JSON.stringify(mentions.repoIds),
      )
    for (const attachmentId of attachmentIds) {
      if (!getRow(sqlite, 'attachments', attachmentId)) objectNotFound('attachment', attachmentId)
      sqlite
        .prepare('UPDATE attachments SET taskId=COALESCE(taskId,?) WHERE id=?')
        .run(taskId, attachmentId)
    }
    append(sqlite, {
      taskId: taskId,
      type: 'task_created',
      payload: { title: p.title, repoId: p.repoId },
      author: requestAuthor,
    })
  })
  tx()
  ctx.deps.coordinator.wakeTask(taskId)
  return taskRow(getRow(sqlite, 'tasks', taskId) as Record<string, unknown>)
}
export const taskGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'tasks', p.id)
  if (!r) objectNotFound('task', p.id)
  return taskRow(r)
}
const taskList: RpcHandler = async (ctx, raw) => {
  parse(
    z
      .object({
        repoId: z.string().optional(),
        status: z.enum(['open', 'closed']).optional(),
        isRecurring: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  const p = raw as { repoId?: string; status?: string; isRecurring?: boolean }
  let q = 'SELECT * FROM tasks WHERE 1=1'
  const vals: unknown[] = []
  if (p.repoId) {
    q += ' AND repoId=?'
    vals.push(p.repoId)
  }
  if (p.status) {
    q += ' AND status=?'
    vals.push(p.status)
  }
  if (p.isRecurring !== undefined) {
    q += ' AND isRecurring=?'
    vals.push(p.isRecurring ? 1 : 0)
  }
  q +=
    " AND EXISTS(SELECT 1 FROM repos WHERE repos.id=tasks.repoId AND repos.repoType<>'systemTest')"
  return {
    items: db(ctx)
      .prepare(`${q} ORDER BY createdAt DESC`)
      .all(...vals)
      .map((r) => taskRow(r as Record<string, unknown>)),
  }
}
const taskEvents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.string(),
      afterEventId: z.number().int().min(0).optional(),
    }),
    raw,
  )
  const rows = db(ctx)
    .prepare('SELECT * FROM taskEvents WHERE taskId=? AND id>? ORDER BY id')
    .all(p.taskId, p.afterEventId ?? 0) as Record<string, unknown>[]
  return {
    items: enrichPullRequestLinks(
      db(ctx),
      rows.map((r) => ({
        id: Number(r.id),
        taskId: String(r.taskId),
        type: String(r.type),
        authorId: r.authorId === null ? null : String(r.authorId),
        authorType: String(r.authorType),
        authorTaskId: r.authorTaskId === null ? null : String(r.authorTaskId),
        createdAt: Number(r.createdAt),
        ...(JSON.parse(String(r.payload)) as Record<string, unknown>),
      })),
    ),
  }
}
type Change = {
  action: 'assign_agent' | 'pause_agent' | 'resume_agent' | 'remove_agent' | 'assign_role'
  agentId?: string
  role?: 'executor' | 'reviewer'
  toAgentId?: string
}
const updateAgents: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: z.string(),
      changes: z
        .array(
          z.object({
            action: z.enum([
              'assign_agent',
              'pause_agent',
              'resume_agent',
              'remove_agent',
              'assign_role',
            ]),
            agentId: z.string().optional(),
            role: z.enum(['executor', 'reviewer']).optional(),
            toAgentId: z.string().optional(),
          }),
        )
        .min(1),
    }),
    raw,
  ) as { id: string; changes: Change[] }
  const sqlite = db(ctx)
  const tx = sqlite.transaction(() => {
    const taskRaw = getRow(sqlite, 'tasks', p.id)
    if (!taskRaw) objectNotFound('task', p.id)
    const task = taskRow(taskRaw) as Record<string, unknown> & ReturnType<typeof taskRow>
    const active = [...(task.agentIds as string[])],
      paused = [...(task.pausedAgentIds as string[])]
    let executor = task.executorAgentId as string | null,
      reviewer = task.reviewerAgentId as string | null
    const repo = getRow(sqlite, 'repos', task.repoId as string) as Record<string, unknown>
    for (const change of p.changes) {
      const aid = change.agentId ?? change.toAgentId
      if (!aid) throw new RpcError('InvalidParams', 'Agent change requires agent id')
      const agent = getRow(sqlite, 'agents', aid)
      if (!agent) objectNotFound('agent', aid)
      assertComputer(sqlite, agent.computerId as string)
      if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
        throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
          repoId: repo.id,
          repoComputerId: repo.computerId,
          agentId: aid,
          agentComputerId: agent.computerId,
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
    const [firstMember, secondMember] = [...active, ...paused]
    if (firstMember === undefined) {
      executor = null
      reviewer = null
    } else {
      executor ??= firstMember
      reviewer ??= secondMember ?? executor
    }
    sqlite
      .prepare(
        'UPDATE tasks SET agentIds=?,pausedAgentIds=?,executorAgentId=?,reviewerAgentId=? WHERE id=?',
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

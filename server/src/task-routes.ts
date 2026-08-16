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
import { isPrivilegedExecutor, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { planAgentChanges, type RequestedTaskAgentChange } from './task-agent-changes.js'
import { recordTaskEvent, taskEventRow } from './task-events.js'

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
    recordTaskEvent(sqlite, { taskId, type: 'task_created', author: requestAuthor, at: time })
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
    items: enrichPullRequestLinks(db(ctx), rows.map(taskEventRow)),
  }
}
const changeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agentId: z.string() }),
  z.object({ action: z.literal('pause_agent'), agentId: z.string() }),
  z.object({ action: z.literal('resume_agent'), agentId: z.string() }),
  z.object({ action: z.literal('remove_agent'), agentId: z.string() }),
  z.object({
    action: z.literal('assign_role'),
    role: z.enum(['executor', 'reviewer']),
    toAgentId: z.string(),
  }),
])
const updateAgents: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string(), changes: z.array(changeSchema).min(1) }), raw) as {
    id: string
    changes: RequestedTaskAgentChange[]
  }
  const sqlite = db(ctx)
  const author = resolveRequestAuthor(ctx)
  if (author.type === 'agent' && !isPrivilegedExecutor(sqlite, author))
    throw new RpcError('PermissionDenied', 'Task member management requires privileged executor')
  let changed = false
  sqlite.transaction(() => {
    const taskRaw = getRow(sqlite, 'tasks', p.id)
    if (!taskRaw) objectNotFound('task', p.id)
    const task = taskRow(taskRaw)
    const repo = getRow(sqlite, 'repos', task.repoId) as Record<string, unknown>
    for (const change of p.changes) {
      const agentId = change.action === 'assign_role' ? change.toAgentId : change.agentId
      const agent = getRow(sqlite, 'agents', agentId)
      if (!agent) objectNotFound('agent', agentId)
      assertComputer(sqlite, String(agent.computerId))
      if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
        throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
          repoId: repo.id,
          repoComputerId: repo.computerId,
          agentId,
          agentComputerId: agent.computerId,
        })
    }
    let planned: ReturnType<typeof planAgentChanges>
    try {
      planned = planAgentChanges(
        {
          agentIds: task.agentIds,
          pausedAgentIds: task.pausedAgentIds,
          executorAgentId: task.executorAgentId,
          reviewerAgentId: task.reviewerAgentId,
        },
        p.changes,
      )
    } catch (error) {
      throw new RpcError('InvalidParams', error instanceof Error ? error.message : String(error))
    }
    if (planned.changes.length > 0) {
      recordTaskEvent(sqlite, {
        taskId: p.id,
        type: 'agents_updated',
        author,
        changes: planned.changes,
        task: planned.task,
      })
      changed = true
    }
    planSessionTarget(sqlite, p.id, now(), { endReason: 'agent_paused' })
  })()
  if (changed) ctx.deps.coordinator.enqueueTask(p.id)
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

import type Database from 'better-sqlite3'
import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import {
  assertComputer,
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
} from './business-shared.js'
import { extractAttachmentRefs as extractRefs } from './markdown-attachments.js'
import { extractMentions } from './markdown-mentions.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { planSessionTarget } from './session-planner.js'
import { planAgentChanges, type RequestedTaskAgentChange } from './task-agent-changes.js'
import { recordTaskEvent } from './task-events.js'
import { applyWorkflow } from './workflow-routes.js'

const HUMAN_OPTIONAL_CONTENT_ACTIONS = new Set([
  'approve-proposal',
  'accept',
  'end',
  'enter-privileged',
  'exit-privileged',
])

export function isHumanWorkflowContentOptional(action: string): boolean {
  return HUMAN_OPTIONAL_CONTENT_ACTIONS.has(action)
}

function commentRow(db: Database.Database, eventId: number) {
  const event = get(db, 'taskEvents', eventId)
  if (!event) nf('taskEvent', eventId)
  const task = get(db, 'tasks', Number(event.taskId))
  if (!task) nf('task', Number(event.taskId))
  const [row] = enrichPullRequestLinks(db, [
    {
      id: Number(event.id),
      repoId: String(task.repoId),
      taskId: Number(event.taskId),
      authorId: event.authorId === null ? null : String(event.authorId),
      authorType:
        event.authorType === 'agent' || event.authorType === 'system'
          ? String(event.authorType)
          : 'human',
      content: event.content === null || event.content === undefined ? '' : String(event.content),
      createdAt: Number(event.createdAt),
    },
  ])
  return { ...row, pullRequestLinks: row?.pullRequestLinks ?? [] }
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        taskId: z.number().int().positive(),
        content: z.string(),
        attachmentRefs: z.array(z.string()).optional(),
        workflowAction: z.string().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.taskId)) nf('task', p.taskId)
  const a = resolveRequestAuthor(ctx)
  const humanMayOmitContent =
    a.type === 'human' &&
    p.content.length === 0 &&
    p.workflowAction !== undefined &&
    isHumanWorkflowContentOptional(p.workflowAction)
  if (
    (!p.workflowAction && p.content.length === 0) ||
    (p.workflowAction && !p.content.trim() && !humanMayOmitContent)
  )
    throw new RpcError('InvalidParams', 'Workflow action requires content')
  const refs = extractRefs(p.content)
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...(p.attachmentRefs ?? [])].sort()))
    throw new RpcError('AttachmentReferenceMismatch', 'Attachment references differ')
  for (const ref of refs) {
    const attachmentId = parseAttachmentRef(ref).id
    const at = db.prepare('SELECT * FROM attachments WHERE id=?').get(attachmentId) as
      | Record<string, unknown>
      | undefined
    if (!at)
      throw new RpcError('AttachmentNotReady', 'Attachment is not ready', {
        attachmentRef: ref,
      })
  }
  const mentions = extractMentions(p.content)
  const wakeTaskIds = new Set<number>()
  const result = db.transaction(() => {
    const current = get(db, 'tasks', p.taskId) as Record<string, unknown>
    let membershipChanged = false

    if (current.status === 'open') {
      const active = JSON.parse(String(current.agentIds)) as string[]
      const paused = JSON.parse(String(current.pausedAgentIds)) as string[]
      const repo = get(db, 'repos', String(current.repoId)) as Record<string, unknown>
      const requested: RequestedTaskAgentChange[] = []
      for (const agentId of mentions.agentIds) {
        const agent = get(db, 'agents', agentId)
        if (!agent || active.includes(agentId)) continue
        assertComputer(db, String(agent.computerId))
        if (repo.repoType === 'local_path' && agent.computerId !== repo.computerId)
          throw new RpcError('RepoComputerMismatch', 'Agent belongs to another Computer', {
            repoId: repo.id,
            repoComputerId: repo.computerId,
            agentId,
            agentComputerId: agent.computerId,
          })
        if (paused.includes(agentId)) {
          if (a.type === 'human') requested.push({ action: 'resume_agent', agentId })
        } else requested.push({ action: 'assign_agent', agentId })
      }
      if (requested.length > 0) {
        const planned = planAgentChanges(
          {
            agentIds: active,
            pausedAgentIds: paused,
            executorAgentId:
              current.executorAgentId === null ? null : String(current.executorAgentId),
            reviewerAgentId:
              current.reviewerAgentId === null ? null : String(current.reviewerAgentId),
          },
          requested,
        )
        if (planned.changes.length > 0) {
          recordTaskEvent(db, {
            taskId: p.taskId,
            type: 'agents_updated',
            author: a,
            changes: planned.changes,
            task: planned.task,
          })
          planSessionTarget(db, p.taskId, Date.now(), { endReason: 'agent_paused' })
          membershipChanged = true
        }
      }
    }

    const eventId = p.workflowAction
      ? applyWorkflow(db, p.taskId, p.workflowAction, p.content, a, current)
      : recordTaskEvent(db, { taskId: p.taskId, type: 'comment', content: p.content, author: a })

    for (const relatedTaskId of mentions.taskIds) {
      if (relatedTaskId === p.taskId || !get(db, 'tasks', relatedTaskId)) continue
      for (const [taskId, otherTaskId] of [
        [p.taskId, relatedTaskId],
        [relatedTaskId, p.taskId],
      ] as Array<[number, number]>) {
        const task = get(db, 'tasks', taskId) as Record<string, unknown>
        const relatedIds = JSON.parse(String(task.relatedIds)) as number[]
        if (!relatedIds.includes(otherTaskId))
          recordTaskEvent(db, {
            taskId,
            type: 'tasks_linked',
            relatedTaskId: otherTaskId,
            author: a,
          })
        wakeTaskIds.add(taskId)
      }
    }
    return { eventId, membershipChanged }
  })()
  if (result.membershipChanged) ctx.deps.coordinator.enqueueTask(p.taskId)
  else ctx.deps.coordinator.wakeTask(p.taskId)
  for (const taskId of wakeTaskIds) if (taskId !== p.taskId) ctx.deps.coordinator.wakeTask(taskId)
  return commentRow(db, result.eventId)
}

const commentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive(),
      afterEventId: z.number().int().min(0).optional(),
    }),
    raw,
  )
  const db = sql(ctx)
  const rows = db
    .prepare(
      `SELECT id FROM taskEvents
       WHERE taskId=? AND id>? AND
         type IN ('comment','auto_follow_up','pull_request_merged','workflow_action')
       ORDER BY id`,
    )
    .all(p.taskId, p.afterEventId ?? 0) as Array<{ id: number }>
  return { items: rows.map((row) => commentRow(db, row.id)) }
}
export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
  register('comment/list', commentList)
}

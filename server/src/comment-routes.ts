import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { extractAttachmentRefs as extractRefs } from './markdown-attachments.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { appendEvent as append } from './task-events.js'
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
  const task = get(db, 'tasks', String(event.taskId))
  if (!task) nf('task', String(event.taskId))
  const payload = JSON.parse(String(event.payload)) as Record<string, unknown>
  const [row] = enrichPullRequestLinks(db, [
    {
      id: Number(event.id),
      repoId: String(task.repoId),
      taskId: String(event.taskId),
      authorId: event.authorId === null ? null : String(event.authorId),
      authorType:
        event.authorType === 'agent' || event.authorType === 'system'
          ? String(event.authorType)
          : 'human',
      content:
        payload.content === null || payload.content === undefined ? '' : String(payload.content),
      createdAt: Number(event.createdAt),
    },
  ])
  return { ...row, pullRequestLinks: row?.pullRequestLinks ?? [] }
}

const commentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      z.object({
        taskId: z.string(),
        content: z.string(),
        attachmentRefs: z.array(z.string()).optional(),
        workflowAction: z.string().optional(),
        authorType: z.string().optional(),
        authorId: z.string().nullable().optional(),
        authorTaskId: z.string().nullable().optional(),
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
    const at = db.prepare('SELECT * FROM attachments WHERE contentRef=?').get(ref) as
      | Record<string, unknown>
      | undefined
    if (!at || at.taskId !== p.taskId || at.status !== 'ready')
      throw new RpcError('AttachmentNotReady', 'Attachment is not ready', {
        contentRef: ref,
      })
  }
  const eventId = db.transaction(() => {
    const id = p.workflowAction
      ? applyWorkflow(db, p.taskId, p.workflowAction, p.content, a)
      : append(db, {
          taskId: p.taskId,
          type: 'comment',
          payload: { content: p.content },
          author: a,
        })
    for (const ref of refs)
      db.prepare(
        "UPDATE attachments SET ownerKind='comment',ownerId=?,updatedAt=? WHERE contentRef=?",
      ).run(String(id), stamp(), ref)
    return id
  })()
  ctx.deps.coordinator.wakeTask(p.taskId)
  return commentRow(db, eventId)
}
const commentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.string(),
      afterEventId: z.number().int().min(0).optional(),
    }),
    raw,
  )
  const db = sql(ctx)
  const rows = db
    .prepare(
      `SELECT id FROM taskEvents
       WHERE taskId=? AND id>? AND (
         type='comment' OR
         (type='stage_changed' AND json_extract(payload,'$.content') IS NOT NULL) OR
         type='workflow_action'
       )
       ORDER BY id`,
    )
    .all(p.taskId, p.afterEventId ?? 0) as Array<{ id: number }>
  return { items: rows.map((row) => commentRow(db, row.id)) }
}
export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
  register('comment/list', commentList)
}

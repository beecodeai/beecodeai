import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  strict,
} from './business-shared.js'
import { extractAttachmentRefs as extractRefs } from './markdown-attachments.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { ensureRequestAuthorNotSpoofed, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { appendEvent as append } from './task-events.js'
import { applyWorkflow } from './workflow-routes.js'

const commentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        taskId: z.string(),
        content: z.string().min(1),
        attachment_refs: z.array(z.string()).optional(),
        workflow_action: z.string().optional(),
        authorType: z.string().optional(),
        authorId: z.string().nullable().optional(),
        authorTaskId: z.string().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.taskId)) nf('task', p.taskId)
  const a = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, a)
  const refs = extractRefs(p.content)
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...(p.attachment_refs ?? [])].sort()))
    throw new RpcError('AttachmentReferenceMismatch', 'Attachment references differ')
  for (const ref of refs) {
    const at = db.prepare('SELECT * FROM attachments WHERE contentRef=?').get(ref) as
      | Record<string, unknown>
      | undefined
    if (!at || at.taskId !== p.taskId || at.status !== 'ready')
      throw new RpcError('AttachmentNotReady', 'Attachment is not ready', { contentRef: ref })
  }
  const eventId = db.transaction(() => {
    const id = p.workflow_action
      ? applyWorkflow(db, p.taskId, p.workflow_action, p.content, a)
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
  return { event_id: eventId }
}
const commentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({ taskId: z.string(), afterEventId: z.number().int().min(0).optional() }),
    raw,
  )
  const db = sql(ctx)
  const rows = (
    db
      .prepare("SELECT * FROM taskEvents WHERE taskId=? AND type='comment' AND id>? ORDER BY id")
      .all(p.taskId, p.afterEventId ?? 0) as Record<string, unknown>[]
  ).map((r) => ({
    id: Number(r.id),
    taskId: String(r.taskId),
    type: String(r.type),
    authorId: r.authorId === null ? null : String(r.authorId),
    authorType: String(r.authorType),
    authorTaskId: r.authorTaskId === null ? null : String(r.authorTaskId),
    createdAt: Number(r.createdAt),
    ...(JSON.parse(String(r.payload)) as Record<string, unknown>),
  }))
  return { items: enrichPullRequestLinks(db, rows) }
}
export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
  register('comment/list', commentList)
}

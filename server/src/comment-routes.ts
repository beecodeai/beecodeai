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
import { ensureRequestAuthorNotSpoofed, resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { appendEvent as append } from './task-events.js'
import { applyWorkflow } from './workflow-routes.js'

const commentCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
      strict({
        task_id: z.string(),
        content: z.string().min(1),
        attachment_refs: z.array(z.string()).optional(),
        workflow_action: z.string().optional(),
        author_type: z.string().optional(),
        author_id: z.string().nullable().optional(),
        author_task_id: z.string().nullable().optional(),
      }),
      raw,
    ),
    db = sql(ctx)
  if (!get(db, 'tasks', p.task_id)) nf('task', p.task_id)
  const a = resolveRequestAuthor(ctx)
  ensureRequestAuthorNotSpoofed(raw as Record<string, unknown>, a)
  const refs = extractRefs(p.content)
  if (JSON.stringify([...refs].sort()) !== JSON.stringify([...(p.attachment_refs ?? [])].sort()))
    throw new RpcError('AttachmentReferenceMismatch', 'Attachment references differ')
  for (const ref of refs) {
    const at = db.prepare('SELECT * FROM attachments WHERE content_ref=?').get(ref) as
      | Record<string, unknown>
      | undefined
    if (!at || at.task_id !== p.task_id || at.status !== 'ready')
      throw new RpcError('AttachmentNotReady', 'Attachment is not ready', { content_ref: ref })
  }
  const tx = db.transaction(() => {
    if (p.workflow_action) return applyWorkflow(db, p.task_id, p.workflow_action, p.content, a)
    return append(db, {
      taskId: p.task_id,
      type: 'comment',
      payload: { content: p.content },
      author: a,
    })
  })
  const eventId = tx()
  const committed = db.prepare('SELECT * FROM task_events WHERE id=?').get(eventId) as Record<string, unknown>
  ctx.deps.taskEvents.publish({ ...committed, id: Number(committed.id), task_id: String(committed.task_id) })
  ctx.deps.coordinator.wakeTask(p.task_id)
  for (const ref of refs)
    db.prepare(
      "UPDATE attachments SET owner_kind='comment',owner_id=?,updated_at=? WHERE content_ref=?",
    ).run(String(eventId), stamp(), ref)
  return { event_id: eventId }
}
const commentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({ task_id: z.string(), after_event_id: z.number().int().min(0).optional() }),
    raw,
  )
  return {
    comments: (
      sql(ctx)
        .prepare(
          "SELECT * FROM task_events WHERE task_id=? AND type='comment' AND id>? ORDER BY id",
        )
        .all(p.task_id, p.after_event_id ?? 0) as Record<string, unknown>[]
    ).map((r) => ({ ...r, ...JSON.parse(r.payload as string), payload: undefined })),
  }
}
export function registerCommentRoutes(register: Register) {
  register('comment/create', commentCreate)
  register('comment/list', commentList)
}

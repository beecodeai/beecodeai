import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
  uuid,
} from './business-shared.js'
import {
  extractAttachmentRefs as extractRefs,
  rewriteAttachmentRefs,
} from './markdown-attachments.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { type Author, appendEvent as append } from './task-events.js'

const taskCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string(), target_repo_id: z.string() }), raw),
    db = sql(ctx),
    source = get(db, 'tasks', p.id)
  if (!source) nf('task', p.id)
  if (!get(db, 'repos', p.target_repo_id)) nf('repo', p.target_repo_id)
  if (source.repo_id === p.target_repo_id)
    throw new RpcError('InvalidParams', 'Target Repo must differ from source Repo')
  if (source.is_recurring) throw new RpcError('InvalidParams', 'Recurring Task cannot be copied')
  if (db.prepare("SELECT 1 FROM sessions WHERE task_id=? AND desired_state='active'").get(p.id))
    throw new RpcError('ObjectInUse', 'Task has active Session')
  const comments = db
    .prepare("SELECT * FROM task_events WHERE task_id=? AND type='comment' ORDER BY id")
    .all(p.id) as Record<string, unknown>[]
  const newId = uuid('task'),
    newRefs = new Map<string, string>(),
    createdFiles: string[] = []
  try {
    for (const event of comments) {
      const content = (JSON.parse(event.payload as string) as { content: string }).content
      for (const ref of extractRefs(content)) {
        if (newRefs.has(ref)) continue
        const at = db
          .prepare("SELECT * FROM attachments WHERE task_id=? AND content_ref=? AND status='ready'")
          .get(p.id, ref) as Record<string, unknown> | undefined
        if (!at) throw new RpcError('AttachmentNotReady', 'Copied attachment is not ready')
        const newRef = `${new Date().toISOString().slice(0, 10).replaceAll('-', '')}/${randomUUID()}.${String(at.filename).split('.').pop()}`
        const target = join(ctx.deps.attachmentDir, newRef)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(join(ctx.deps.attachmentDir, ref), target)
        createdFiles.push(target)
        newRefs.set(ref, newRef)
      }
    }
    const result = db.transaction(() => {
      const num = (
          db
            .prepare('SELECT COALESCE(MAX(num),0)+1 n FROM tasks WHERE repo_id=?')
            .get(p.target_repo_id) as { n: number }
        ).n,
        t = stamp()
      db.prepare(
        `INSERT INTO tasks(id,num,repo_id,title,description,status,created_at,updated_at) VALUES(?,?,?,?,?,'open',?,?)`,
      ).run(newId, num, p.target_repo_id, source.title, source.description, t, t)
      append(db, {
        taskId: newId,
        type: 'task_created',
        payload: { title: source.title, repo_id: p.target_repo_id },
        author: resolveRequestAuthor(ctx),
      })
      for (const [oldRef, newRef] of newRefs) {
        const at = db
          .prepare('SELECT * FROM attachments WHERE content_ref=?')
          .get(oldRef) as Record<string, unknown>
        db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
          uuid('attachment'),
          newId,
          'task',
          newId,
          at.filename,
          at.media_type,
          at.size_bytes,
          newRef,
          'ready',
          t,
          t,
        )
      }
      for (const e of comments) {
        let content = (JSON.parse(e.payload as string) as { content: string }).content
        content = rewriteAttachmentRefs(content, newRefs)
        append(db, {
          taskId: newId,
          type: 'comment',
          payload: { content },
          author: {
            type: e.author_type as Author['type'],
            id: e.author_id as string | null,
            taskId: e.author_task_id as string | null,
          },
          at: Math.min(e.created_at as number, t - 1),
        })
      }
      db.prepare("UPDATE tasks SET status='closed',closed_at=?,updated_at=? WHERE id=?").run(
        t,
        t,
        p.id,
      )
      append(db, {
        taskId: p.id,
        type: 'task_closed',
        payload: {},
        author: { type: 'system', id: null, taskId: null },
      })
      append(db, {
        taskId: newId,
        type: 'comment',
        payload: {
          content: `此任务从 ${source.repo_id} 复制过来 → [#${p.id}](mention://task/${p.id})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      append(db, {
        taskId: p.id,
        type: 'comment',
        payload: {
          content: `此任务已复制到 ${p.target_repo_id} → [#${newId}](mention://task/${newId})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      for (const [a, b] of [
        [p.id, newId],
        [newId, p.id],
      ] as Array<[string, string]>) {
        const row = get(db, 'tasks', a) as Record<string, unknown>
        const links = arr(row.related_ids)
        links.push(b)
        db.prepare('UPDATE tasks SET related_ids=? WHERE id=?').run(JSON.stringify(links), a)
        append(db, {
          taskId: a,
          type: 'tasks_linked',
          payload: { related_task_id: b },
          author: { type: 'system', id: null, taskId: null },
        })
      }
      return task(get(db, 'tasks', newId) as Record<string, unknown>)
    })
    const copied = result()
    ctx.deps.coordinator.wakeTask(p.id)
    ctx.deps.coordinator.wakeTask(newId)
    return copied
  } catch (e) {
    for (const f of createdFiles) rmSync(f, { force: true })
    throw e
  }
}

export function registerTaskCopyRoutes(register: Register) {
  register('task/copy', taskCopy)
}

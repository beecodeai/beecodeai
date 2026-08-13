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
  const p = parse(strict({ id: z.string(), target_repoId: z.string() }), raw),
    db = sql(ctx),
    source = get(db, 'tasks', p.id)
  if (!source) nf('task', p.id)
  if (!get(db, 'repos', p.target_repoId)) nf('repo', p.target_repoId)
  if (source.repoId === p.target_repoId)
    throw new RpcError('InvalidParams', 'Target Repo must differ from source Repo')
  if (source.isRecurring) throw new RpcError('InvalidParams', 'Recurring Task cannot be copied')
  if (db.prepare("SELECT 1 FROM sessions WHERE taskId=? AND desiredState='active'").get(p.id))
    throw new RpcError('ObjectInUse', 'Task has active Session')
  const comments = db
    .prepare("SELECT * FROM taskEvents WHERE taskId=? AND type='comment' ORDER BY id")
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
          .prepare("SELECT * FROM attachments WHERE taskId=? AND contentRef=? AND status='ready'")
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
            .prepare('SELECT COALESCE(MAX(num),0)+1 n FROM tasks WHERE repoId=?')
            .get(p.target_repoId) as { n: number }
        ).n,
        t = stamp()
      db.prepare(
        `INSERT INTO tasks(id,num,repoId,title,description,status,createdAt,updatedAt) VALUES(?,?,?,?,?,'open',?,?)`,
      ).run(newId, num, p.target_repoId, source.title, source.description, t, t)
      append(db, {
        taskId: newId,
        type: 'task_created',
        payload: { title: source.title, repoId: p.target_repoId },
        author: resolveRequestAuthor(ctx),
      })
      for (const [oldRef, newRef] of newRefs) {
        const at = db.prepare('SELECT * FROM attachments WHERE contentRef=?').get(oldRef) as Record<
          string,
          unknown
        >
        db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
          uuid('attachment'),
          newId,
          'task',
          newId,
          at.filename,
          at.mediaType,
          at.sizeBytes,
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
            type: e.authorType as Author['type'],
            id: e.authorId as string | null,
            taskId: e.authorTaskId as string | null,
          },
          at: Math.min(e.createdAt as number, t - 1),
        })
      }
      db.prepare("UPDATE tasks SET status='closed',closedAt=?,updatedAt=? WHERE id=?").run(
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
          content: `此任务从 ${source.repoId} 复制过来 → [#${p.id}](mention://task/${p.id})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      append(db, {
        taskId: p.id,
        type: 'comment',
        payload: {
          content: `此任务已复制到 ${p.target_repoId} → [#${newId}](mention://task/${newId})`,
        },
        author: { type: 'system', id: null, taskId: null },
      })
      for (const [a, b] of [
        [p.id, newId],
        [newId, p.id],
      ] as Array<[string, string]>) {
        const row = get(db, 'tasks', a) as Record<string, unknown>
        const links = arr(row.relatedIds)
        links.push(b)
        db.prepare('UPDATE tasks SET relatedIds=? WHERE id=?').run(JSON.stringify(links), a)
        append(db, {
          taskId: a,
          type: 'tasks_linked',
          payload: { related_taskId: b },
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

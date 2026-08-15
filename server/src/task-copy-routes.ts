import { z } from 'zod'
import {
  getRow as get,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
  taskRow as task,
  uuid,
} from './business-shared.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { recordTaskEvent } from './task-events.js'

const taskCopy: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: z.string(), targetRepoId: z.string() }), raw),
    db = sql(ctx),
    source = get(db, 'tasks', p.id)
  if (!source) nf('task', p.id)
  if (!get(db, 'repos', p.targetRepoId)) nf('repo', p.targetRepoId)
  if (source.repoId === p.targetRepoId)
    throw new RpcError('InvalidParams', 'Target Repo must differ from source Repo')
  if (source.isRecurring) throw new RpcError('InvalidParams', 'Recurring Task cannot be copied')
  if (db.prepare("SELECT 1 FROM sessions WHERE taskId=? AND desiredState='active'").get(p.id))
    throw new RpcError('ObjectInUse', 'Task has active Session')
  const comments = db
    .prepare("SELECT * FROM taskEvents WHERE taskId=? AND type='comment' ORDER BY id")
    .all(p.id) as Record<string, unknown>[]
  const newId = uuid('task')
  const result = db.transaction(() => {
    const num = (
        db
          .prepare('SELECT COALESCE(MAX(num),0)+1 n FROM tasks WHERE repoId=?')
          .get(p.targetRepoId) as { n: number }
      ).n,
      t = stamp()
    db.prepare(
      `INSERT INTO tasks(id,num,repoId,title,description,status,createdAt,updatedAt) VALUES(?,?,?,?,?,'open',?,?)`,
    ).run(newId, num, p.targetRepoId, source.title, source.description, t, t)
    recordTaskEvent(db, {
      taskId: newId,
      type: 'task_created',
      author: resolveRequestAuthor(ctx),
    })
    for (const e of comments)
      recordTaskEvent(db, {
        taskId: newId,
        type: 'comment',
        content: String(e.content),
        author:
          e.authorType === 'agent'
            ? {
                type: 'agent',
                id: String(e.authorId),
                taskId: String(e.authorTaskId),
              }
            : { type: e.authorType === 'system' ? 'system' : 'human', id: null, taskId: null },
        at: Math.min(e.createdAt as number, t - 1),
      })
    recordTaskEvent(db, {
      taskId: p.id,
      type: 'task_closed',
      author: { type: 'system', id: null, taskId: null },
    })
    recordTaskEvent(db, {
      taskId: newId,
      type: 'comment',
      content: `此任务从 ${source.repoId} 复制过来 → [#${p.id}](mention://task/${p.id})`,
      author: { type: 'system', id: null, taskId: null },
    })
    recordTaskEvent(db, {
      taskId: p.id,
      type: 'comment',
      content: `此任务已复制到 ${p.targetRepoId} → [#${newId}](mention://task/${newId})`,
      author: { type: 'system', id: null, taskId: null },
    })
    for (const [a, b] of [
      [p.id, newId],
      [newId, p.id],
    ] as Array<[string, string]>) {
      recordTaskEvent(db, {
        taskId: a,
        type: 'tasks_linked',
        relatedTaskId: b,
        author: { type: 'system', id: null, taskId: null },
      })
    }
    return task(get(db, 'tasks', newId) as Record<string, unknown>)
  })()
  ctx.deps.coordinator.wakeTask(p.id)
  ctx.deps.coordinator.wakeTask(newId)
  return result
}

export function registerTaskCopyRoutes(register: Register) {
  register('task/copy', taskCopy)
}

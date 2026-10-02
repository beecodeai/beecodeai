import { eq } from 'drizzle-orm'
import { tasks } from './db/schema.js'
import { RpcError } from './errors.js'
import { canReadRepo, type RepoPermissionDb, type RepoReadActor } from './repo-visibility.js'

/**
 * Workfile 读归属：Computer owner ∪ sourceTask 所属库成员/owner ∪ 超管。
 * 跨任务/跨库引用按 workfile 自身的 sourceTaskId（来源任务）判，不按引用方任务——
 * 否则任何库成员把 ref 贴进自己任务即可读，归属判定失效。
 */
export async function assertWorkfileReadable(
  db: RepoPermissionDb,
  row: { ownerUserId: number | null; sourceTaskId: number },
  actor: RepoReadActor,
): Promise<void> {
  if (actor.isSuperAdmin) return
  if (row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId) return
  const [task] = await db
    .select({ repoId: tasks.repoId })
    .from(tasks)
    .where(eq(tasks.id, row.sourceTaskId))
    .limit(1)
  if (task && (await canReadRepo(db, actor, Number(task.repoId)))) return
  throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
}

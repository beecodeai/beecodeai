import { RpcError } from './errors.js'
import {
  canReadTeam,
  type RepoPermissionDb,
  type RepoReadActor,
  taskReadTarget,
} from './repo-visibility.js'

/**
 * Workfile 读归属：Computer owner ∪ sourceTask 团队/超管；软删库/软删团队一律拒绝（B3）。
 * 跨任务引用按 workfile 自身的 sourceTaskId（来源任务）判，不按引用方任务——
 * 否则任何团队成员把 ref 贴进自己任务即可读，归属判定失效。
 */
export async function assertWorkfileReadable(
  db: RepoPermissionDb,
  row: { ownerUserId: number | null; sourceTaskId: number },
  actor: RepoReadActor,
): Promise<void> {
  const target = await taskReadTarget(db, row.sourceTaskId)
  if (!target || target.repoDeleted || target.teamDeleted)
    throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  if (actor.isSuperAdmin) return
  if (row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId) return
  if (target.teamIsSystem)
    throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  if (await canReadTeam(db, actor, target.teamId)) return
  throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
}

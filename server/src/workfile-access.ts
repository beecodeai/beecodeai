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
 *
 * 可用性跟随任务生命周期：来源任务关闭即不可读（文件要到目录 TTL 清理才消失，不能等
 * daemon 退化成「文件不可用 / 电脑离线」）。权限先于关闭态，非成员不借错误差异探知他人 workfile。
 */
export async function assertWorkfileReadable(
  db: RepoPermissionDb,
  row: { ownerUserId: number | null; sourceTaskId: number },
  actor: RepoReadActor,
): Promise<void> {
  const target = await taskReadTarget(db, row.sourceTaskId)
  if (!target || target.repoDeleted || target.teamDeleted)
    throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  const ownsComputer = row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId
  if (!actor.isSuperAdmin && !ownsComputer) {
    if (target.teamIsSystem)
      throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
    if (!(await canReadTeam(db, actor, target.teamId)))
      throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  }
  if (target.status === 'closed')
    throw new RpcError('WorkfileUnavailable', '任务已关闭，工作区文件已失效')
}

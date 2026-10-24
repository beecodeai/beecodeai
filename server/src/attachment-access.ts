import { RpcError } from './errors.js'
import {
  canReadTeam,
  type RepoPermissionDb,
  type RepoReadActor,
  taskReadTarget,
} from './repo-visibility.js'

function attachmentPermissionDenied(): RpcError {
  return new RpcError('PermissionDenied', '你没有访问该附件的权限', undefined, 403)
}

/**
 * 孤儿附件（taskId IS NULL）= 上传者草稿：仅创建者或超管可读；历史 NULL 行只有超管。
 * actor 语义与 repo-visibility 一致：Human 取本人，Agent 取其 Computer owner（含超管）。
 * 本函数只覆盖孤儿，供 task/create 认领校验（已挂附件跳过，跨任务引用照旧）使用。
 */
export function assertOrphanAttachmentReadable(
  row: { taskId: number | null; createdByUserId: number | null },
  actor: RepoReadActor,
): void {
  if (row.taskId !== null) return
  if (actor.isSuperAdmin) return
  const creator = row.createdByUserId === null ? null : Number(row.createdByUserId)
  if (creator !== null && creator === actor.userId) return
  throw attachmentPermissionDenied()
}

/**
 * 附件读归属（读侧闭环）。
 * - 孤儿（taskId IS NULL）：创建者或超管。
 * - 已挂任务：先拒软删库/软删团队（B3：软删库不可见），再按任务团队判成员/超管。
 * - 任务行缺失（dangling taskId）：超管外一律拒绝（fail-closed）。
 * system 团队是隐藏自检域，仅超管可读。
 */
export async function assertTaskAttachmentReadable(
  db: RepoPermissionDb,
  taskId: number,
  actor: RepoReadActor,
): Promise<void> {
  const target = await taskReadTarget(db, taskId)
  if (!target || target.repoDeleted || target.teamDeleted) throw attachmentPermissionDenied()
  if (target.teamIsSystem) {
    if (actor.isSuperAdmin) return
    throw attachmentPermissionDenied()
  }
  if (await canReadTeam(db, actor, target.teamId)) return
  throw attachmentPermissionDenied()
}

export async function assertAttachmentReadable(
  db: RepoPermissionDb,
  row: { taskId: number | null; createdByUserId: number | null },
  actor: RepoReadActor,
): Promise<void> {
  if (row.taskId === null) {
    assertOrphanAttachmentReadable(row, actor)
    return
  }
  await assertTaskAttachmentReadable(db, row.taskId, actor)
}

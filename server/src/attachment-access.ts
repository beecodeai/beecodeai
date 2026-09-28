import { RpcError } from './errors.js'
import type { RepoReadActor } from './repo-visibility.js'

/**
 * 附件读归属（本任务只判孤儿；已挂附件按任务所属代码库，读侧闭环另议）。
 * 孤儿（taskId IS NULL）= 上传者草稿：仅创建者或超管可读；历史 NULL 行只有超管。
 * actor 语义与 repo-visibility 一致：Human 取本人，Agent 取其 Computer owner（含超管）。
 */
export function assertOrphanAttachmentReadable(
  row: { taskId: number | null; createdByUserId: number | null },
  actor: RepoReadActor,
): void {
  if (row.taskId !== null) return
  const creator = row.createdByUserId === null ? null : Number(row.createdByUserId)
  if (actor.isSuperAdmin || creator === actor.userId) return
  throw new RpcError('PermissionDenied', '你没有访问该附件的权限', undefined, 403)
}

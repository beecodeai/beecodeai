import { eq } from 'drizzle-orm'
import { tasks } from './db/schema.js'
import { RpcError } from './errors.js'
import { canReadRepo, type RepoPermissionDb, type RepoReadActor } from './repo-visibility.js'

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
 * - 已挂任务（taskId 非空）：任务所属库成员/owner 或超管；createdByUserId 不是独立读路径。
 * - 任务行缺失（dangling taskId）：超管外一律拒绝（fail-closed）。
 */
export async function assertAttachmentReadable(
  db: RepoPermissionDb,
  row: { taskId: number | null; createdByUserId: number | null },
  actor: RepoReadActor,
): Promise<void> {
  if (row.taskId === null) {
    assertOrphanAttachmentReadable(row, actor)
    return
  }
  if (actor.isSuperAdmin) return
  const [task] = await db
    .select({ repoId: tasks.repoId })
    .from(tasks)
    .where(eq(tasks.id, row.taskId))
    .limit(1)
  if (task && (await canReadRepo(db, actor, Number(task.repoId)))) return
  throw attachmentPermissionDenied()
}

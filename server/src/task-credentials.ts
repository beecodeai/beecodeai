import { and, arrayContains, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { numberArray } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, credentials, tasks } from './db/schema.js'
import { canReadTeam, type RepoReadActor } from './repo-visibility.js'
import { RpcError } from './rpc.js'

// 事务句柄类型直接用 ServerOrm 的 transaction 参数，不要 import task-events 的 TaskTransaction，
// 否则 task-events -> task-credentials -> task-events 形成循环依赖。
type CredentialTx = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export function mergeCredentialIds(existing: number[], incoming: number[]): number[] {
  return [...new Set([...existing, ...incoming])]
}

/**
 * 新增任务凭证授权的单一校验函数。task/create、评论 mention、task/authorizeCredential 共用：
 * - 个人：owner 必须是当前 actor；
 * - 团队：actor 必须能读该团队（团队凭证可跨团队授权到 actor 能读的任务）；
 * - 任务临时：只能在本任务，taskId 必须相等；
 * - 不存在/已删 -> InvalidParams。
 *
 * 只校验本次新增 id；已有 id 不重复校验。任一失败抛错，由调用方决定整条拒绝/审计。
 */
export async function resolveAuthorizableCredentialIds(
  tx: CredentialTx,
  params: {
    taskId: number | null
    ids: number[]
    actor: RepoReadActor
  },
): Promise<number[]> {
  const unique = [...new Set(params.ids.map((id) => Number(id)))]
  if (unique.length === 0) return []
  const rows = await tx
    .select({
      id: credentials.id,
      ownerUserId: credentials.ownerUserId,
      teamId: credentials.teamId,
      taskId: credentials.taskId,
    })
    .from(credentials)
    .where(and(inArray(credentials.id, unique), isNull(credentials.deletedAt)))
  const byId = new Map(rows.map((row) => [Number(row.id), row]))
  const result: number[] = []
  for (const id of unique) {
    const row = byId.get(id)
    if (!row) throw new RpcError('InvalidParams', `凭证 ${id} 不存在或已删除`)
    if (row.taskId !== null && row.taskId !== undefined) {
      if (params.taskId === null || Number(row.taskId) !== params.taskId)
        throw new RpcError('InvalidParams', `凭证 ${id} 属于其他任务`)
    } else if (row.teamId !== null && row.teamId !== undefined) {
      if (!(await canReadTeam(tx, params.actor, Number(row.teamId))))
        throw new RpcError('PermissionDenied', `你没有凭证 ${id} 所属团队的权限`)
    } else if (Number(row.ownerUserId) !== params.actor.userId) {
      throw new RpcError('PermissionDenied', `你没有凭证 ${id} 的权限`)
    }
    result.push(id)
  }
  return result
}

/**
 * 软删凭证的唯一实现：清空秘密、释放名称、置 deletedAt，并从所有任务摘除授权。
 *
 * 锁序固定为「任务（按 id 升序）→ 凭证」：任务关闭/凭证删除/团队删除都走这里，
 * 与任务行先锁的既有事务顺序一致，避免并发死锁。
 * 已删行不参与改名（任务临时凭证本来就不改名）；返回实际软删的 id。
 */
export async function softDeleteCredentials(
  tx: CredentialTx,
  ids: number[],
  at: number,
  scopeTaskId?: number,
): Promise<number[]> {
  const unique = [...new Set(ids.map((id) => Number(id)))]
  if (unique.length === 0) return []

  const referenced = or(...unique.map((id) => arrayContains(tasks.credentialIds, [id])))
  const taskRows = await tx
    .select({ id: tasks.id, credentialIds: tasks.credentialIds })
    .from(tasks)
    .where(scopeTaskId === undefined ? referenced : and(eq(tasks.id, scopeTaskId), referenced))
    .orderBy(tasks.id)
    .for('update')

  const rows = await tx
    .select({ id: credentials.id, taskId: credentials.taskId })
    .from(credentials)
    .where(and(inArray(credentials.id, unique), isNull(credentials.deletedAt)))
    .for('update')
  // 无论凭证行是否已被并发删除，都先把这些 id 从任务声明里摘掉（幂等清理）。
  const target = new Set(unique)
  for (const task of taskRows) {
    const current = numberArray(task.credentialIds)
    const next = current.filter((id) => !target.has(id))
    if (next.length === current.length) continue
    await tx.update(tasks).set({ credentialIds: next, updatedAt: at }).where(eq(tasks.id, task.id))
  }

  const liveIds = rows.map((row) => Number(row.id))
  if (liveIds.length === 0) return []

  await tx
    .update(credentialFiles)
    .set({ content: '', sizeBytes: 0, updatedAt: at })
    .where(inArray(credentialFiles.credentialId, liveIds))

  const taskScopedIds = rows
    .filter((row) => row.taskId !== null && row.taskId !== undefined)
    .map((row) => Number(row.id))
  const taskScoped = new Set(taskScopedIds)
  const namedIds = liveIds.filter((id) => !taskScoped.has(id))
  if (taskScopedIds.length > 0)
    await tx
      .update(credentials)
      .set({ envText: '', deletedAt: at, updatedAt: at })
      .where(and(inArray(credentials.id, taskScopedIds), isNull(credentials.deletedAt)))
  if (namedIds.length > 0)
    await tx
      .update(credentials)
      .set({
        name: sql`${credentials.name} || ' #' || ${credentials.id}::text`,
        envText: '',
        deletedAt: at,
        updatedAt: at,
      })
      .where(and(inArray(credentials.id, namedIds), isNull(credentials.deletedAt)))
  return liveIds
}

/**
 * 任务关闭时清空任务作用域凭证：清 envText、文件 content、sizeBytes=0、软删，
 * 并从 tasks.credentialIds 摘除这批 id。无文件 IO。
 */
export async function deleteTaskCredentials(
  tx: CredentialTx,
  taskId: number,
  at: number,
): Promise<void> {
  const rows = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.taskId, taskId), isNull(credentials.deletedAt)))
  await softDeleteCredentials(
    tx,
    rows.map((row) => Number(row.id)),
    at,
    taskId,
  )
}

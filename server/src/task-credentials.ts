import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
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
 * 不额外 SELECT ... FOR UPDATE：条件 UPDATE 本身就是并发安全的（只有一个事务能命中未删行），
 * tasks.credentialIds 用一条 JSONB 语句原子摘除，避免读改写数组。任务行锁只保留在
 * task/authorizeCredential 这类既有的读改写路径上；凭证删除先落 deletedAt，授权侧在任务锁内
 * 重新确认凭证未删，二者并发时最终不会留下已删凭证的授权。
 * 返回本次实际软删的 id。
 */
export async function softDeleteCredentials(
  tx: CredentialTx,
  ids: number[],
  at: number,
  scopeTaskId?: number,
): Promise<number[]> {
  const unique = [...new Set(ids.map((id) => Number(id)))]
  if (unique.length === 0) return []

  // 条件 UPDATE 即删除：并发删除只有一个事务能命中未删行；返回实际命中的 id。
  const rows = await tx
    .update(credentials)
    .set({
      name: sql`CASE WHEN ${credentials.taskId} IS NULL THEN ${credentials.name} || ' #' || ${credentials.id}::text ELSE ${credentials.name} END`,
      envText: '',
      deletedAt: at,
      updatedAt: at,
    })
    .where(and(inArray(credentials.id, unique), isNull(credentials.deletedAt)))
    .returning({ id: credentials.id })

  await tx
    .update(credentialFiles)
    .set({ content: '', sizeBytes: 0, updatedAt: at })
    .where(inArray(credentialFiles.credentialId, unique))

  // 一条 UPDATE 原子摘除数组元素，不做「先读数组再写回」，因此不需要任务行锁。
  const idList = sql.join(
    unique.map((id) => sql`${id}`),
    sql`, `,
  )
  const contains = sql.join(
    unique.map((id) => sql`${tasks.credentialIds} @> ${JSON.stringify([id])}::jsonb`),
    sql` OR `,
  )
  await tx
    .update(tasks)
    .set({
      credentialIds: sql`COALESCE((
        SELECT jsonb_agg(value ORDER BY ordinality)
        FROM jsonb_array_elements(${tasks.credentialIds}) WITH ORDINALITY AS t(value, ordinality)
        WHERE (value #>> '{}')::int NOT IN (${idList})
      ), '[]'::jsonb)`,
      updatedAt: at,
    })
    .where(
      and(scopeTaskId === undefined ? undefined : eq(tasks.id, scopeTaskId), sql`(${contains})`),
    )

  return rows.map((row) => Number(row.id))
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

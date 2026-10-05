import { and, eq, inArray, isNull } from 'drizzle-orm'
import { numberArray } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, credentials, tasks } from './db/schema.js'
import { RpcError } from './rpc.js'

// 事务句柄类型直接用 ServerOrm 的 transaction 参数，不要 import task-events 的 TaskTransaction，
// 否则 task-events -> task-credentials -> task-events 形成循环依赖。
type CredentialTx = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export function mergeCredentialIds(existing: number[], incoming: number[]): number[] {
  return [...new Set([...existing, ...incoming])]
}

/**
 * 统一校验凭证 mention：逐 id 要求存在且未删；task 作用域要求 taskId 相等
 * （taskId=null 时一律拒绝 task 凭证）。返回去重后的合法 id。
 *
 * 四个入口共用（task/create、task/update、recordTaskEvent、createTemporary）：
 * 写入源头拒绝跨任务/已删引用，避免 daemon 物化时才失败。
 */
export async function resolveTaskCredentialIds(
  tx: CredentialTx,
  taskId: number | null,
  ids: number[],
): Promise<number[]> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return []
  const rows = await tx
    .select({ id: credentials.id, taskId: credentials.taskId })
    .from(credentials)
    .where(and(inArray(credentials.id, unique), isNull(credentials.deletedAt)))
  const ownerTask = new Map(
    rows.map((row) => [Number(row.id), row.taskId === null ? null : Number(row.taskId)]),
  )
  const result: number[] = []
  for (const id of unique) {
    if (!ownerTask.has(id)) throw new RpcError('InvalidParams', `凭证 ${id} 不存在或已删除`)
    const owner = ownerTask.get(id)!
    if (owner !== null && (taskId === null || owner !== taskId))
      throw new RpcError('InvalidParams', `凭证 ${id} 属于其他任务`)
    result.push(id)
  }
  return result
}

/** 纯清正文 + 软删给定行；调用方保证 id 已按需过滤（本任务 / 未删）。 */
async function clearCredentialSecrets(
  tx: CredentialTx,
  ids: number[],
  at: number,
): Promise<number[]> {
  const unique = [...new Set(ids.map((id) => Number(id)))]
  if (unique.length === 0) return []
  await tx
    .update(credentials)
    .set({ envText: '', deletedAt: at, updatedAt: at })
    .where(inArray(credentials.id, unique))
  await tx
    .update(credentialFiles)
    .set({ content: '', sizeBytes: 0, updatedAt: at })
    .where(inArray(credentialFiles.credentialId, unique))
  return unique
}

/**
 * task/update 移除凭证时用：只处理 candidateIds 里属于本任务（credentials.taskId == taskId）
 * 且未删的行。候选里即使混入库 / 个人凭证 id 也不会命中，绝不误删。
 */
export async function clearRemovedTaskScopedCredentials(
  tx: CredentialTx,
  taskId: number,
  candidateIds: number[],
  at: number,
): Promise<number[]> {
  const unique = [...new Set(candidateIds.map((id) => Number(id)))]
  if (unique.length === 0) return []
  const rows = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(
      and(
        inArray(credentials.id, unique),
        eq(credentials.taskId, taskId),
        isNull(credentials.deletedAt),
      ),
    )
  return clearCredentialSecrets(
    tx,
    rows.map((row) => Number(row.id)),
    at,
  )
}

/**
 * 任务关闭 / 仓库删除时清空任务作用域凭证：清 envText、文件 content、sizeBytes=0、软删，
 * 并从 tasks.credentialIds 摘除这批 id。无文件 IO（替换旧的附件字节删除）。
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
  const ids = rows.map((row) => Number(row.id))
  if (ids.length === 0) return
  const cleared = await clearCredentialSecrets(tx, ids, at)
  const [task] = await tx
    .select({ credentialIds: tasks.credentialIds })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!task) return
  await tx
    .update(tasks)
    .set({
      credentialIds: numberArray(task.credentialIds).filter((id) => !cleared.includes(Number(id))),
      updatedAt: at,
    })
    .where(eq(tasks.id, taskId))
}

import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { requireComputerPrincipal } from './computer-principal.js'
import { tasks } from './db/schema.js'
import type { RpcHandler } from './rpc.js'

/** Closed Task daemon-materialization cleanup delay, in seconds. */
export const DEFAULT_TASK_TTL_SECONDS = 10 * 60
/**
 * 会话消息（Daemon 的 session-stores）保留期，秒：任务关闭满一年才允许删除。
 *
 * 与 Daemon 本地粗筛阈值（session-store 文件静默满一年）必须是同一个数：
 * 粗筛只决定"要不要问"，真正判过期在这里。两处可配就会漂移。
 */
export const SESSION_STORE_RETENTION_SECONDS = 365 * 24 * 60 * 60
/** 单次候选查询的 taskId 上限。 */
export const MAX_CLEANUP_CANDIDATES = 500

const cleanupCandidatesSchema = z.object({
  taskIds: z.array(IdSchema).min(1).max(MAX_CLEANUP_CANDIDATES),
})

/**
 * Daemon 扫描本机 tasks/* 与会话库目录后询问中心：这些 taskId 现在能否清理。
 * 判定只看中心事实（任务存在、closed、closedAt 超各自保留期），不要求本机有 session——
 * 这样孤儿任务根也能被本机回收；活跃 Session 的守卫在 Daemon 本地删除路径。
 *
 * 一个请求返回两组：
 * - cleanableTaskIds：任务根（工作目录）可删，关闭超 TTL；
 * - cleanableSessionStoreTaskIds：会话消息可删，关闭超保留期。
 *
 * Daemon 只把本地粗筛后的候选 taskId 发来（根已删 + 静默满一年），所以 id 数量不随历史增长。
 */
export const cleanupCandidatesHandler: RpcHandler = async (ctx, raw) => {
  const p = parse(cleanupCandidatesSchema, raw)
  requireComputerPrincipal(ctx)
  // TTL<=0 是既有契约的"禁用清理"，不能翻成"立即可清"。
  const taskCleanupEnabled = ctx.deps.taskCleanupTtlSeconds > 0
  const sessionStoreCleanupEnabled = ctx.deps.sessionStoreRetentionSeconds > 0
  if (!taskCleanupEnabled && !sessionStoreCleanupEnabled)
    return { cleanableTaskIds: [], cleanableSessionStoreTaskIds: [] }
  const ids = [...new Set(p.taskIds)]
  const now = Date.now()
  const taskCutoff = now - ctx.deps.taskCleanupTtlSeconds * 1000
  const sessionStoreCutoff = now - ctx.deps.sessionStoreRetentionSeconds * 1000
  const rows = await sql(ctx)
    .select({ id: tasks.id, closedAt: tasks.closedAt })
    .from(tasks)
    .where(
      and(
        inArray(tasks.id, ids),
        eq(tasks.status, 'closed'),
        isNotNull(tasks.closedAt),
        // 两组取较宽的那个 cutoff，分组在内存里做；请求本身只有一批 id、一次查询。
        lte(tasks.closedAt, Math.max(taskCutoff, sessionStoreCutoff)),
      ),
    )
    .orderBy(tasks.id)
  const closedAtOf = (row: { closedAt: unknown }) => Number(row.closedAt)
  return {
    cleanableTaskIds: taskCleanupEnabled
      ? rows.filter((row) => closedAtOf(row) <= taskCutoff).map((row) => Number(row.id))
      : [],
    cleanableSessionStoreTaskIds: sessionStoreCleanupEnabled
      ? rows.filter((row) => closedAtOf(row) <= sessionStoreCutoff).map((row) => Number(row.id))
      : [],
  }
}

export function registerTaskCleanupRoutes(register: Register) {
  register('daemon/task/cleanupCandidates', cleanupCandidatesHandler)
}

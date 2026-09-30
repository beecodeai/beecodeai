import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { requireComputerPrincipal } from './computer-principal.js'
import { tasks } from './db/schema.js'
import type { RpcHandler } from './rpc.js'

/** Closed Task daemon-materialization cleanup delay, in seconds. */
export const DEFAULT_TASK_TTL_SECONDS = 3 * 24 * 60 * 60
/** 单次候选查询的 taskId 上限。 */
export const MAX_CLEANUP_CANDIDATES = 500

const cleanupCandidatesSchema = z
  .object({ taskIds: z.array(IdSchema).min(1).max(MAX_CLEANUP_CANDIDATES) })
  .strict()

/**
 * Daemon 扫描本机 tasks/* 后询问中心：这些 taskId 现在能否清理。
 * 判定只看中心事实（任务存在、closed、closedAt 超 TTL），不要求本机有 session——
 * 这样孤儿任务根也能被本机回收；活跃 Session 的守卫在 Daemon 本地删除路径。
 */
export const cleanupCandidatesHandler: RpcHandler = async (ctx, raw) => {
  const p = parse(cleanupCandidatesSchema, raw)
  requireComputerPrincipal(ctx)
  // TTL<=0 是既有契约的"禁用清理"，不能翻成"立即可清"。
  if (ctx.deps.taskCleanupTtlSeconds <= 0) return { cleanableTaskIds: [] }
  const ids = [...new Set(p.taskIds)]
  const cutoff = Date.now() - ctx.deps.taskCleanupTtlSeconds * 1000
  const rows = await sql(ctx)
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        inArray(tasks.id, ids),
        eq(tasks.status, 'closed'),
        isNotNull(tasks.closedAt),
        lte(tasks.closedAt, cutoff),
      ),
    )
    .orderBy(tasks.id)
  return { cleanableTaskIds: rows.map((row) => Number(row.id)) }
}

export function registerTaskCleanupRoutes(register: Register) {
  register('daemon/task/cleanupCandidates', cleanupCandidatesHandler)
}

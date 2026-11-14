import { and, eq, isNull } from 'drizzle-orm'
import type { ServerDatabase } from './db/database.js'
import { computers, type EngineObservation } from './db/schema.js'

/** computer/runtimeInfo（manage 视图）里参与 blockedBy 的字段。 */
export interface ObservedEngine {
  type: string
  availability: 'available' | 'unavailable'
  error?: string | undefined
}

/**
 * 把 manage 视图的引擎列表投影成最后观测快照。
 *
 * 只保留 blockedBy 用得到的三态：daemon 带回 error 就是 failed，否则按 availability。
 * 版本、安装阶段、错误原文都不存——它们不改变任何判定。
 */
export function toEngineStates(
  items: readonly ObservedEngine[],
): Record<string, EngineObservation> {
  const states: Record<string, EngineObservation> = {}
  for (const item of items) {
    if (item.error !== undefined) states[item.type] = 'failed'
    else states[item.type] = item.availability
  }
  return states
}

/**
 * 写入最后一次引擎观测。best-effort：写失败只记日志，不能让客户端已经拿到的详情失败；
 * daemon 失败时调用方根本不会走到这里，旧快照因此保留。
 */
export async function recordEngineStates(
  db: ServerDatabase,
  computerId: number,
  states: Record<string, EngineObservation>,
  at = Date.now(),
): Promise<void> {
  try {
    await db.orm
      .update(computers)
      .set({ lastEngineStatesJson: states, updatedAt: at })
      .where(and(eq(computers.id, computerId), isNull(computers.deletedAt)))
  } catch (error) {
    // best-effort：写库失败只 warn，只记 message，不打印快照/电脑 ID。
    console.warn(
      '[computer] 引擎状态快照写入失败',
      error instanceof Error ? error.message : 'unknown',
    )
  }
}

/** 写入最后一次模型检测结果；成功/失败语义由调用方聚合，这里只落一个状态。 */
export async function recordModelTestStatus(
  db: ServerDatabase,
  computerId: number,
  status: 'success' | 'failed',
  at = Date.now(),
): Promise<void> {
  try {
    await db.orm
      .update(computers)
      .set({ lastModelTestStatus: status, updatedAt: at })
      .where(and(eq(computers.id, computerId), isNull(computers.deletedAt)))
  } catch (error) {
    // best-effort：写库失败只 warn，只记 message，不打印状态/电脑 ID。
    console.warn(
      '[computer] 模型检测状态写入失败',
      error instanceof Error ? error.message : 'unknown',
    )
  }
}

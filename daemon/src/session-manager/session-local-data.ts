/**
 * 会话本机数据的「让位」与「进度校正」。
 *
 * 两类动作，只在这里落地（分类阶段只判断，不写）：
 * - renameStaleSessionStore：本机这行断点属于别的会话（或无法证明属于当前会话）时，
 *   把消息库原地改名让位，新会话在规范路径重建；数据不删、不搬目录、不自动清理。
 * - reconcileLocalSessionData：按 ensure 判定执行 reset（改名 + 删断点行）或 lower
 *   （把游标下调到服务端水位，只降不升）。
 */

import { existsSync, renameSync } from 'node:fs'

import type { DrizzleDb } from '../db/database'
import { deleteSessionCheckpoint, lowerConsumedEventId } from '../db/session-checkpoints'
import { sessionStorePath } from '../services/task-paths'

/** 本机会话数据无法安全复用（改名/删行失败等）：让 prepare 失败并可见，不带病启动。 */
export class LocalSessionDataError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'LocalSessionDataError'
  }
}

export type LocalDataAction =
  | { kind: 'none' }
  | {
      kind: 'reset'
      reason: 'identity-mismatch' | 'ownership-mismatch' | 'unknown-identity-overflow'
      /** 断点里的旧 taskId：改名旧库时要按它定位，而不是请求里的新 task。 */
      staleTaskId?: number
    }
  | { kind: 'lower'; watermark: number }

/**
 * 原地改名：`<sessionId>.sqlite` → `<sessionId>.stale-<label>.sqlite`，连同 -wal/-shm/.writer-lease。
 * 目标已存在时跳过（重试幂等）。返回改后的基础路径，便于日志/测试断言。
 */
export function renameStaleSessionStore(
  taskId: number,
  sessionId: number,
  label: string | number,
): string {
  const store = sessionStorePath(taskId, sessionId)
  const safeLabel = String(label).replace(/[^0-9a-zA-Z-]/g, '') || 'unknown'
  const staleBase = store.replace(/\.sqlite$/, `.stale-${safeLabel}.sqlite`)
  const pairs: Array<[string, string]> = [
    [store, staleBase],
    [`${store}-wal`, `${staleBase}-wal`],
    [`${store}-shm`, `${staleBase}-shm`],
    [`${store}.writer-lease`, `${staleBase}.writer-lease`],
  ]
  for (const [from, to] of pairs) {
    if (!existsSync(from)) continue
    if (existsSync(to)) continue
    try {
      renameSync(from, to)
    } catch (error) {
      throw new LocalSessionDataError(`本地会话数据改名失败：${from} -> ${to}`, { cause: error })
    }
  }
  return staleBase
}

/**
 * 按分类结果落库/落盘。顺序不变量：需要改名时，改名成功前不删断点行；
 * 任何一步失败都保持数据原样，下次重试还能重新识别。
 */
export function reconcileLocalSessionData(
  db: DrizzleDb,
  params: {
    sessionId: number
    taskId: number
    action: LocalDataAction
    staleLabel?: number | null
  },
): void {
  const { action } = params
  if (action.kind === 'none') return
  if (action.kind === 'lower') {
    lowerConsumedEventId(db, params.sessionId, action.watermark)
    console.info(
      JSON.stringify({
        component: 'session-local-data',
        kind: 'cursor-lowered',
        sessionId: params.sessionId,
        watermark: action.watermark,
      }),
    )
    return
  }
  const label = params.staleLabel ?? 'unknown'
  const stale = renameStaleSessionStore(params.taskId, params.sessionId, label)
  console.info(
    JSON.stringify({
      component: 'session-local-data',
      kind: 'stale-session-data',
      sessionId: params.sessionId,
      taskId: params.taskId,
      reason: action.reason,
      renamedTo: stale,
    }),
  )
  try {
    deleteSessionCheckpoint(db, params.sessionId)
  } catch (error) {
    throw new LocalSessionDataError(`删除本机断点失败（旧库已改名为 ${stale}）`, { cause: error })
  }
}

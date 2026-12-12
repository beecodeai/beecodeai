/**
 * 会话的恢复分类。
 *
 * daemon 重启或 ensure 没有 entry 时，只有确实有未收口的工作（未收口 turn / 未消费 Task Event）
 * 才物化 runtime；读本机 Message Store 判定，读失败按「需要续跑」处理，宁可多拉起一次也不丢工作。
 *
 * 本函数**只读**：不写库、不动文件。要做的数据动作（改名让位 / 删断点 / 下调游标）
 * 作为分类结果返回，由 SessionManager 在确认要启动或需要修复时落地。
 */

import { existsSync } from 'node:fs'

import type { DrizzleDb } from '../db/database'
import { getSessionCheckpoint } from '../db/session-checkpoints'
import { sessionStorePath } from '../services/task-paths'
import { SessionMessageReader } from '../session/message-store/sqlite-store'
import { shouldContinueFromFacts } from '../session/restart-continuation'
import type { SessionServerClient } from './server-client'
import type { LocalDataAction } from './session-local-data'
import type { EnsureSessionRequest } from './session-manager-contract'

export interface SessionResumeDeps {
  db: DrizzleDb
  client(): SessionServerClient
}

export interface SessionRecoveryClassification {
  /** 是否需要物化 runtime。 */
  hasWork: boolean
  /** 启动前（或不启动时）要落地的本机数据动作。 */
  action: LocalDataAction
}

export function resumableRuntimeId(deps: SessionResumeDeps, sessionId: number) {
  return getSessionCheckpoint(deps.db, sessionId)?.runtimeSessionId ?? null
}

function shouldContinueAfterRestart(sessionId: number, taskId: number): boolean {
  const storePath = sessionStorePath(taskId, sessionId)
  if (!existsSync(storePath)) return false
  let reader: SessionMessageReader | undefined
  try {
    reader = new SessionMessageReader(sessionId, storePath)
    return shouldContinueFromFacts(reader.listControlFacts(0))
  } catch (error) {
    console.error(`[recovery] continuation classification failed for ${sessionId}:`, error)
    return true
  } finally {
    reader?.close()
  }
}

export async function classifySessionRecovery(
  deps: SessionResumeDeps,
  request: EnsureSessionRequest,
): Promise<SessionRecoveryClassification> {
  const checkpoint = getSessionCheckpoint(deps.db, request.sessionId)

  // 归属不同 = 一定是另一个会话：本机这行不能复用（按断点里的旧 task 清理）。
  if (
    checkpoint &&
    ((checkpoint.taskId !== null && checkpoint.taskId !== request.taskId) ||
      (checkpoint.agentId !== null && checkpoint.agentId !== request.agentId))
  )
    return {
      hasWork: true,
      action: {
        kind: 'reset',
        reason: 'ownership-mismatch',
        ...(checkpoint.taskId === null ? {} : { staleTaskId: checkpoint.taskId }),
      },
    }

  // 身份不同（两边都知道）= 服务端会话换了（换库/重建后编号撞车）。
  if (
    checkpoint &&
    checkpoint.sessionCreatedAt !== null &&
    request.createdAt !== undefined &&
    checkpoint.sessionCreatedAt !== request.createdAt
  )
    return { hasWork: true, action: { kind: 'reset', reason: 'identity-mismatch' } }

  try {
    const page = await deps
      .client()
      .catchUpTaskEvents(request.sessionId, checkpoint?.lastConsumedEventId ?? 0, 1)
    // 水位缺失 = 不知道：不下调（默认成 0 会把整段历史重放一遍）。
    const watermark = page.watermark
    const cursorAhead =
      checkpoint !== undefined &&
      watermark !== undefined &&
      checkpoint.lastConsumedEventId > watermark
    if (cursorAhead) {
      // 身份未知的老行：证不了是同一会话，按外来数据处理（唯一会重放的分支）。
      if (checkpoint.sessionCreatedAt === null)
        return {
          hasWork: true,
          action: { kind: 'reset', reason: 'unknown-identity-overflow' },
        }
      // 同一会话、服务端数据回退：只把游标下调到水位，不重放、不重置引擎。
      // 但未收口的 turn 仍要立刻续跑（重启 + 回退同时发生时不能等下一个事件）。
      return {
        hasWork: shouldContinueAfterRestart(request.sessionId, request.taskId),
        action: { kind: 'lower', watermark },
      }
    }
    const hasWork =
      page.items.length > 0 || shouldContinueAfterRestart(request.sessionId, request.taskId)
    return { hasWork, action: { kind: 'none' } }
  } catch (error) {
    console.error(`[recovery] task event classification failed for ${request.sessionId}:`, error)
    return { hasWork: true, action: { kind: 'none' } }
  }
}

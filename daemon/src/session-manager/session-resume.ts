/**
 * 会话的恢复分类。
 *
 * daemon 重启或 ensure 没有 entry 时，只有确实有未收口的工作（未收口 turn / 未消费 Task Event）
 * 才物化 runtime；读本机 Message Store 判定，读失败按「需要续跑」处理，宁可多拉起一次也不丢工作。
 */

import { existsSync } from 'node:fs'

import type { DrizzleDb } from '../db/database'
import { getSessionCheckpoint } from '../db/session-checkpoints'
import { sessionStorePath } from '../services/task-paths'
import { SessionMessageReader } from '../session/message-store/sqlite-store'
import { shouldContinueFromFacts } from '../session/restart-continuation'
import type { SessionServerClient } from './server-client'
import type { EnsureSessionRequest } from './session-manager-contract'

export interface SessionResumeDeps {
  db: DrizzleDb
  client(): SessionServerClient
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

export function classifySessionRecovery(
  deps: SessionResumeDeps,
  request: EnsureSessionRequest,
): Promise<boolean> {
  if (shouldContinueAfterRestart(request.sessionId, request.taskId)) return Promise.resolve(true)
  return (async () => {
    try {
      const checkpoint = getSessionCheckpoint(deps.db, request.sessionId)
      const page = await deps
        .client()
        .catchUpTaskEvents(request.sessionId, checkpoint?.lastConsumedEventId ?? 0, 1)
      return page.items.length > 0
    } catch (error) {
      console.error(`[recovery] task event classification failed for ${request.sessionId}:`, error)
      return true
    }
  })()
}

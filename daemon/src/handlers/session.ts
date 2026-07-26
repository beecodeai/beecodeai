/**
 * RPC Handlers — Session 管理
 *
 * 只读操作：
 * 1. session/list — 查询 SQLite（按派生 status 过滤）
 * 2. session/get — 获取单个 session 详情
 * 3. session/getMessages — 获取消息历史（含容错重启）
 *
 * 生命周期操作：
 * 4. session/interrupt — 中断当前 turn
 * 5. session/close — 关闭 session（设置 ended_at + 广播）
 * 6. session/abandon — 废弃 session（永久关闭，不可 reopen）
 */

import { existsSync } from 'node:fs'
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import {
  abandonSession,
  closeSession,
  getSession,
  listSessions,
  updateEndedReason,
} from '../db/sessions'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  SessionAbandonParamsSchema,
  SessionCloseParamsSchema,
  SessionGetContextUsageParamsSchema,
  SessionGetMessagesParamsSchema,
  SessionGetParamsSchema,
  SessionGitStatusParamsSchema,
  SessionInterruptParamsSchema,
  SessionListParamsSchema,
} from '../schemas/wire-inbound/session'
import {
  SessionGitStatusResponseSchema,
  SessionInterruptResponseSchema,
  SessionMessagesEnvelopeSchema,
} from '../schemas/wire-outbound/sessions'
import { deriveSessionStatus, toSessionRowOut } from '../services/session-status'
import { broadcastSessionUpdated } from './broadcast'
import { getGitInfo } from './git-status'

// ============================================================================
// session/list — 按条件筛选 session
// ============================================================================

export const handleSessionList: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/list', SessionListParamsSchema, rawParams)
  const db = getDatabase()
  const sessions = listSessions(db, {
    taskId: params.task_id,
    agentId: params.agent_id,
  })

  // 先派生 status，再按 status 过滤
  const withStatus = sessions.map((s) => ({
    row: s,
    status: deriveSessionStatus(ctx.registry, s),
  }))

  const filtered = params.status ? withStatus.filter((s) => s.status === params.status) : withStatus

  return filtered.map((s) => toSessionRowOut(ctx.registry, s.row))
}

// ============================================================================
// session/get — 获取单个 session 详情
// ============================================================================

export const handleSessionGet: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/get', SessionGetParamsSchema, rawParams)
  const db = getDatabase()
  const session = getSession(db, params.id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }
  return toSessionRowOut(ctx.registry, session)
}

// ============================================================================
// session/getMessages — 获取消息历史（v4.3: 读 per-session store）
// ============================================================================

export const handleSessionGetMessages: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('session/getMessages', SessionGetMessagesParamsSchema, rawParams)
  const db = getDatabase()

  // 检查 session 存在
  const session = getSession(db, params.session_id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }

  // 尝试从 per-session store 读取
  try {
    const { join } = await import('node:path')
    const { taskSessionsDir } = await import('../services/task-paths')
    const storePath = join(taskSessionsDir(session.task_id), `${params.session_id}.sqlite`)
    if (!existsSync(storePath)) {
      return SessionMessagesEnvelopeSchema.parse({ messages: [], snapshotSeq: 0, hasMore: false })
    }
    const { SessionMessageReader } = await import('../session/message-store/sqlite-store')
    const reader = new SessionMessageReader(params.session_id, storePath)
    try {
      const maxSeq = reader.maxSeq()
      if (maxSeq === 0) {
        // 空 store：session 尚未产生消息或旧 session 无 store
        return SessionMessagesEnvelopeSchema.parse({ messages: [], snapshotSeq: 0, hasMore: false })
      }

      const beforeSeq = params.beforeSeq ?? maxSeq + 1
      const limit = params.limit ?? 50
      const { messages, hasMore } = reader.listNormalizedPage({ beforeSeq, limit })
      return SessionMessagesEnvelopeSchema.parse({
        messages,
        snapshotSeq: maxSeq,
        hasMore,
      })
    } finally {
      reader.close()
    }
  } catch (e) {
    // Existing but unreadable stores are data-loss faults, not empty history.
    console.warn(
      `[session/getMessages] Failed to read store for session ${params.session_id}:`,
      e instanceof Error ? e.message : String(e),
    )
    throw new RpcError(
      'InternalError',
      `Failed to read message store: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
}

// ============================================================================
// session/interrupt — 中断当前 turn
// ============================================================================

export const handleSessionInterrupt: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/interrupt', SessionInterruptParamsSchema, rawParams)
  const db = getDatabase()

  // 检查 session 存在且未结束
  const session = getSession(db, params.session_id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }
  if (session.ended_at !== null) {
    throw new RpcError('SessionNotOpened', 'Session 已结束')
  }

  // 中断当前 turn
  await ctx.registry.interrupt(params.session_id)

  return SessionInterruptResponseSchema.parse({ interrupted: true })
}

// ============================================================================
// session/close — 关闭 session
// ============================================================================

export const handleSessionClose: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/close', SessionCloseParamsSchema, rawParams)
  const db = getDatabase()

  // 检查 session 存在
  const session = getSession(db, params.id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }

  // 关闭 SDK session（如果未结束）
  if (session.ended_at === null) {
    try {
      await ctx.registry.close(params.id, { closeCause: 'manual' })
    } catch (err) {
      console.debug('[session/close] registry.close 失败（session 可能已关闭）:', err)
    }
  }

  // 关闭数据库记录（设置 ended_at）
  const updated = closeSession(db, params.id)
  if (!updated) {
    throw new RpcError('SessionUpdateFailed', '更新 Session 状态失败')
  }
  // 仅在尚未设置原因时写 ended_reason='closed'（不覆盖已有的 'abandoned' 等值）
  if (session.ended_reason === null) {
    updateEndedReason(db, params.id, 'closed')
  }
  // 重新读取以获得 ended_reason
  const fresh = getSession(db, params.id)!

  const sessionOut = toSessionRowOut(ctx.registry, fresh)
  broadcastSessionUpdated(sessionOut)
  return sessionOut
}

// ============================================================================
// session/abandon — 废弃 session（永久关闭）
// ============================================================================

export const handleSessionAbandon: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/abandon', SessionAbandonParamsSchema, rawParams)
  const db = getDatabase()

  // 检查 session 存在
  const session = getSession(db, params.id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }

  // 关闭 SDK session（如果未结束）
  if (session.ended_at === null) {
    try {
      await ctx.registry.close(params.id, { closeCause: 'manual' })
    } catch (err) {
      console.debug('[session/abandon] registry.close 失败（session 可能已关闭）:', err)
    }
  }

  // 废弃：设 ended_at（如未设）+ ended_reason='abandoned'
  const updated = abandonSession(db, params.id)
  if (!updated) {
    throw new RpcError('SessionUpdateFailed', '更新 Session 状态失败')
  }

  const sessionOut = toSessionRowOut(ctx.registry, updated)
  broadcastSessionUpdated(sessionOut)
  return sessionOut
}

// ============================================================================
// session/getContextUsage — 获取上下文用量
// ============================================================================

export const handleSessionGetContextUsage: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound(
    'session/getContextUsage',
    SessionGetContextUsageParamsSchema,
    rawParams,
  )
  const entry = ctx.registry.get(params.session_id)
  if (!entry) {
    throw new RpcError('SessionNotFound', 'Session 不存在或未打开')
  }

  const db = getDatabase()
  const session = getSession(db, params.session_id)
  const runtimeType = session?.runtime_type ?? 'unknown'

  try {
    const result =
      (await entry.session.getContextUsage?.()) ??
      ({
        status: 'unavailable',
        reason: 'sdk_not_supported',
        message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      } as const)
    if (result.status === 'unavailable') {
      console.info('[session/getContextUsage] unavailable', {
        session_id: params.session_id,
        runtime: runtimeType,
        reason: result.reason,
      })
    }
    return { ...result, runtime: runtimeType }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    console.error('[session/getContextUsage] error', {
      session_id: params.session_id,
      runtime: runtimeType,
      error: errMsg,
    })
    return {
      status: 'unavailable',
      reason: 'no_data',
      message: '获取上下文窗口用量失败。',
      detail: errMsg,
      runtime: runtimeType,
    }
  }
}

// ============================================================================
// session/gitStatus — 获取 session 工作目录的 Git 状态
// ============================================================================

export const handleSessionGitStatus: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('session/gitStatus', SessionGitStatusParamsSchema, rawParams)
  const db = getDatabase()
  const session = getSession(db, params.session_id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }
  const gitInfo = getGitInfo(session.workdir) ?? null
  return SessionGitStatusResponseSchema.parse({ gitInfo })
}

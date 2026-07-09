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

import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { parseInbound } from '../api-helpers'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { getModelProvider } from '../db/model-providers'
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
import { ensureSessionOpen } from '../services/session-lifecycle'
import { deriveSessionStatus, toSessionRowOut } from '../services/session-status'
import { injectSubagentMessages } from '../session/subagent-injector'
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
// session/getMessages — 获取消息历史
// ============================================================================

export const handleSessionGetMessages: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('session/getMessages', SessionGetMessagesParamsSchema, rawParams)
  const db = getDatabase()

  // 检查 session 存在
  const session = getSession(db, params.session_id)
  if (!session) {
    throw new RpcError('SessionNotFound', 'Session 不存在')
  }

  // 容错重启：DB 中 ended_at IS NULL 但 registry 内存里没有 entry
  // 场景：daemon 重启 / SDK 死亡后被 onSessionDead 回调清理（但可能尚未触发）
  // 重新拉起 SDK 以便 getMessages 能读到新生成的消息
  if (session.ended_at === null && !ctx.registry.get(params.session_id)) {
    try {
      await ensureSessionOpen(ctx.registry, params.session_id)
    } catch (e) {
      // 重启失败不阻塞，继续返回历史消息（如果 SDK 之前产生过 transcript）
      console.warn(
        `[session/getMessages] Failed to restart session ${params.session_id}:`,
        e instanceof Error ? e.message : String(e),
      )
      // 兜底清理：ensureSessionOpen 内部 throw 前已调用 markSessionFailed
      // （含 closeSession + system comment），此处只补充清理 registry 中
      // 可能残留的 preparing entry（markSessionFailed 的 registry.close 是
      // fire-and-forget，异步失败时 entry 会残留）
      try {
        ctx.registry.close(params.session_id).catch(() => undefined)
      } catch {
        // best-effort
      }
    }
  }

  // ═══ Codex 路径：app-server thread/read ═══
  if (session.runtime_type === 'codex') {
    if (!session.runtime_session_id) {
      // 新建 session 尚未有 thread_id（首次 turn 未完成）→ 返回空
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }

    try {
      const { getCodexHistory } = await import('../runtime/codex/history')
      const result = await getCodexHistory(session.runtime_session_id)
      return SessionMessagesEnvelopeSchema.parse({ messages: result.messages })
    } catch (e) {
      console.warn(
        `[session/getMessages] Failed to get Codex history for session ${params.session_id}:`,
        e instanceof Error ? e.message : String(e),
      )
      // 降级：返回空消息（不抛错，前端有最坏情况的回退显示）
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }
  }

  // ═══ OpenCode / MiMo 路径：临时 per-session server 查询历史 ═══
  if (session.runtime_type === 'opencode' || session.runtime_type === 'mimocode') {
    if (!session.runtime_session_id) {
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }

    try {
      // 获取 agent provider 配置
      const agentRow = getAgent(getDatabase(), session.agent_id)
      if (!agentRow?.provider_id) {
        return SessionMessagesEnvelopeSchema.parse({ messages: [] })
      }
      const provider = getModelProvider(getDatabase(), agentRow.provider_id)
      if (!provider) {
        return SessionMessagesEnvelopeSchema.parse({ messages: [] })
      }
      const { buildOpencodeProviderFromEnv, createPerSessionServer } = await import(
        '../services/opencode-server'
      )
      const providerConfig = buildOpencodeProviderFromEnv(agentRow.provider_id, provider.env)
      if (!providerConfig) {
        return SessionMessagesEnvelopeSchema.parse({ messages: [] })
      }

      const { runtimeToServeCommand } = await import('../runtime/manager')
      const serveCommand = runtimeToServeCommand(session.runtime_type)

      // 临时启动 per-session server 查询历史
      const server = await createPerSessionServer(serveCommand, [providerConfig])
      try {
        const { getOpenCodeHistory } = await import('../runtime/opencode/history')
        const { createOpencodeClient } = await import('@opencode-ai/sdk')
        const client = createOpencodeClient({ baseUrl: server.url, directory: session.workdir })
        const result = await getOpenCodeHistory(client, session.runtime_session_id)
        return SessionMessagesEnvelopeSchema.parse({ messages: result })
      } finally {
        server.close()
      }
    } catch (e) {
      console.warn(
        `[session/getMessages] Failed to get OpenCode history for session ${params.session_id}:`,
        e instanceof Error ? e.message : String(e),
      )
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }
  }

  // ═══ CodeBuddy 路径 ═══
  if (session.runtime_type === 'codebuddy') {
    if (!session.runtime_session_id) {
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }

    try {
      const { getCodeBuddyHistory } = await import('../runtime/codebuddy/history')
      let providerEnv: Record<string, string> = {}
      const provider = getModelProvider(
        getDatabase(),
        session.agent_id ? (getAgent(getDatabase(), session.agent_id)?.provider_id ?? '') : '',
      )
      if (provider) providerEnv = provider.env
      const messages = await getCodeBuddyHistory({
        sessionId: session.runtime_session_id,
        workdir: session.workdir,
        providerEnv,
      })
      return SessionMessagesEnvelopeSchema.parse({ messages })
    } catch (e) {
      console.warn(
        `[session/getMessages] Failed to get CodeBuddy history for session ${params.session_id}:`,
        e instanceof Error ? e.message : String(e),
      )
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }
  }

  // ═══ Goose 路径：短进程 session/load 回放历史 ═══
  if (session.runtime_type === 'goose') {
    if (!session.runtime_session_id) {
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }

    try {
      const { getGooseHistory } = await import('../runtime/goose/history')
      const result = await getGooseHistory(session.runtime_session_id, session.workdir)
      return SessionMessagesEnvelopeSchema.parse({ messages: result.messages })
    } catch (e) {
      console.warn(
        `[session/getMessages] Failed to get Goose history for session ${params.session_id}:`,
        e instanceof Error ? e.message : String(e),
      )
      return SessionMessagesEnvelopeSchema.parse({ messages: [] })
    }
  }

  // ═══ Qwen Code 路径：本版不读历史，返回空 ═══
  if (session.runtime_type === 'qwencode') {
    return SessionMessagesEnvelopeSchema.parse({ messages: [] })
  }

  // ═══ Claude 路径：SDK getSessionMessages ═══
  const rawMessages = await getSessionMessages(params.session_id, {
    dir: session.workdir,
    limit: params.limit,
    offset: params.offset,
    includeSystemMessages: params.includeSystemMessages,
  })

  // 注入 subagent 消息
  const messages = await injectSubagentMessages(params.session_id, rawMessages)
  return SessionMessagesEnvelopeSchema.parse({ messages })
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
      await ctx.registry.close(params.id)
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
      await ctx.registry.close(params.id)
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

  const result = await entry.session.getContextUsage()
  if (result.status === 'unavailable') {
    console.info('[session/getContextUsage] unavailable', {
      session_id: params.session_id,
      runtime: runtimeType,
      reason: result.reason,
    })
  }
  return { ...result, runtime: runtimeType }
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

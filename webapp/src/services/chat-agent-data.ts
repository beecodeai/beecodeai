/**
 * chat-agent-data.ts — 会话侧数据模型（唯一的 source of truth）
 *
 * SessionData: session-scoped flat block list（不再有 Turn 概念）。
 * StateMachineContext: session-scoped，跨事件保留的路由映射。
 *
 * 状态机通过 Immer draft 直接修改 SessionData + StateMachineContext。
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'
import type { ContentBlock } from '@/types/chat.js'

// ── Session 数据（session-scoped，切换 session 时替换） ──

export interface SessionData {
  sessionId: number | null
  /** 所有消息按时间序排列的 flat 列表（不再有 Turn 概念） */
  blocks: ContentBlock[]
  eventLog: SDKMessage[]
  loading: boolean
  /** 本会话累计成功压缩次数；每条 system/context_compaction 标记 +1（见 system-handler）。 */
  compactionCount: number
}

// ── 状态机上下文（session-scoped，跨事件保留） ──

export interface StateMachineContext {
  /** Anthropic tool_use_id → blockId 映射（tool_result 回填用） */
  toolUseIdMap: Map<string, string>
  /** parent_tool_use_id → blocks 数组 index 映射（子代理消息路由用） */
  subagentMap: Map<string, number>
}

// ── 工厂函数 ──

export function createInitialSessionData(sessionId: number | null): SessionData {
  return {
    sessionId,
    blocks: [],
    eventLog: [],
    loading: true,
    compactionCount: 0,
  }
}

export function createInitialSMContext(): StateMachineContext {
  return {
    toolUseIdMap: new Map(),
    subagentMap: new Map(),
  }
}

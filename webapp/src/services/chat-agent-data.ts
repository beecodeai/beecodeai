/**
 * chat-agent-data.ts — Agent 核心数据模型（唯一的 source of truth）
 *
 * SessionData: session-scoped flat block list（不再有 Turn 概念）。
 * StateMachineContext: session-scoped，streaming 时暂存。
 * AgentCoreData: agent-scoped，跨 session 保留（selectedProvider, panels）。
 *
 * Zustand store 持有 Record<agentId, AgentCoreData>。
 * 状态机通过 Immer draft 直接修改 SessionData + StateMachineContext。
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'
import type { ContentBlock } from '@/types/chat.js'

// ── Panel 状态（简化版，不依赖外部模块） ──

interface PanelState<T = unknown> {
  open: boolean
  loading: boolean
  data: T | null
}

interface PanelsState {
  mcp: PanelState
  slash: PanelState
  context: PanelState
  account: PanelState
  history: PanelState
  subagent: unknown | null
  sessionInfo: boolean
}

// ── Session 数据（session-scoped，切换 session 时替换） ──

export interface SessionData {
  sessionId: string
  /** 所有消息按时间序排列的 flat 列表（不再有 Turn 概念） */
  blocks: ContentBlock[]
  eventLog: SDKMessage[]
  isStreaming: boolean
  loading: boolean
}

// ── 状态机上下文（session-scoped，streaming 时暂存） ──

export interface StateMachineContext {
  /** content_block index → blockId 映射（流式 delta 更新用） */
  activeBlockMap: Map<number, string>
  /** Anthropic tool_use_id → blockId 映射（tool_result 回填用） */
  toolUseIdMap: Map<string, string>
  /** 已经由 stream_event 累积过的 Anthropic message.id（去重用） */
  streamedMessageIds: Set<string>
  /** parent_tool_use_id → blocks 数组 index 映射（子代理消息路由用） */
  subagentMap: Map<string, number>
  /** 单调递增 ID 计数器 */
  idCounter: number
}

// ── Agent 核心数据（agent-scoped + 组合 session 数据） ──

/** 单个 Agent 的全量数据 — Zustand store 的唯一 source of truth */
export interface AgentCoreData {
  // ══ Session 数据（session-scoped） ══
  sessionData: SessionData

  // ══ 状态机上下文（session-scoped） ══
  smContext: StateMachineContext

  // ══ Agent UI（agent-scoped，跨 session 保留） ══
  selectedProvider: string | null
  panels: PanelsState
}

// ── 工厂函数 ──

export function createInitialSessionData(sessionId: string): SessionData {
  return {
    sessionId,
    blocks: [],
    eventLog: [],
    isStreaming: false,
    loading: true,
  }
}

export function createInitialSMContext(): StateMachineContext {
  return {
    activeBlockMap: new Map(),
    toolUseIdMap: new Map(),
    streamedMessageIds: new Set(),
    subagentMap: new Map(),
    idCounter: 0,
  }
}

export function createInitialAgentCoreData(): AgentCoreData {
  return {
    sessionData: createInitialSessionData(''),
    smContext: createInitialSMContext(),
    selectedProvider: null,
    panels: {
      mcp: { open: false, loading: false, data: null },
      slash: { open: false, loading: false, data: null },
      context: { open: false, loading: false, data: null },
      account: { open: false, loading: false, data: null },
      history: { open: false, loading: false, data: null },
      subagent: null,
      sessionInfo: false,
    },
  }
}

/** Next unique ID within a single event processing batch */
export function nextId(ctx: StateMachineContext, prefix: string): string {
  ctx.idCounter += 1
  return `${prefix}-${ctx.idCounter}`
}

// 兼容性导出（过渡期）
export type AgentChatData = AgentCoreData
export const createInitialAgentChatData = createInitialAgentCoreData

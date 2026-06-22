/**
 * chat-agent-data.ts — Agent 核心数据模型（唯一的 source of truth）
 *
 * 数据按生命周期分为三层：
 * - SessionData: session-scoped，切换 session 时替换
 * - StateMachineContext: session-scoped，streaming 时暂存
 * - AgentCoreData: agent-scoped，跨 session 保留（selectedProvider, panels）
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

// ── 对话数据类型 ──

/** 用户输入 */
export interface UserInput {
  id: string
  text: string
  timestamp: number
  imageUrls?: string[]
  /** 消息发送状态：pending=已发送等待服务端确认，confirmed=服务端已回放确认 */
  sendStatus?: 'pending' | 'confirmed'
}

/** AI 回复 */
export interface AssistantResponse {
  id: string
  blocks: ContentBlock[]
  status: 'streaming' | 'complete' | 'error'
  startedAt: number
  completedAt?: number
}

/** 对话轮次 */
export interface Turn {
  id: string
  userInput?: UserInput
  assistantResponse?: AssistantResponse
  createdAt: number
}

/** 待处理的权限/追问回调 */
export interface PendingPermission {
  callbackId: string
  callbackType: string
  /** 原始工具输入，approve 时作为 updatedInput 回传 */
  input?: Record<string, unknown>
}

// ── Session 数据（session-scoped，切换 session 时替换） ──

export interface SessionData {
  sessionId: string
  turns: Turn[]
  lastMessageUuid: string | null
  contextUsage: { used: number; total: number } | null
  statusText: string | null
  suggestedPrompt: string | null
  pendingPermissions: Map<string, PendingPermission>
  eventLog: SDKMessage[]
  isStreaming: boolean
  loading: boolean
  expandedTurns: Set<string>
  expandedBlocks: Set<string>
}

// ── 状态机上下文（session-scoped，streaming 时暂存） ──

export interface StateMachineContext {
  /** content_block index → blockId 映射（流式处理用） */
  activeBlockMap: Map<number, string>
  /** Anthropic tool_use_id → blockId 映射（tool_result 回填用） */
  toolUseIdMap: Map<string, string>
  /** 已经由 stream_event 累积过的 Anthropic message.id（去重用） */
  streamedMessageIds: Set<string>
  /** subagent 消息缓冲区：tool_use_id → 收集到的 ContentBlock[] */
  subagentBuffers: Map<string, ContentBlock[]>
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
    turns: [],
    lastMessageUuid: null,
    contextUsage: null,
    statusText: null,
    suggestedPrompt: null,
    pendingPermissions: new Map(),
    eventLog: [],
    isStreaming: false,
    loading: true,
    expandedTurns: new Set(),
    expandedBlocks: new Set(),
  }
}

export function createInitialSMContext(): StateMachineContext {
  return {
    activeBlockMap: new Map(),
    toolUseIdMap: new Map(),
    streamedMessageIds: new Set(),
    subagentBuffers: new Map(),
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

// 兼容性导出（过渡期）
export type AgentChatData = AgentCoreData
export const createInitialAgentChatData = createInitialAgentCoreData

/**
 * 对话页面类型定义 — V4 flat block 模型
 *
 * 所有消息统一为 ContentBlock，按时间序排列在 SessionData.blocks 中。
 * 不再有 Turn / UserInput / AssistantResponse 概念。
 */

// ─── User Message ──────────────────────────────────────────────────────

export interface UserMessageBlock {
  type: 'user_message'
  id: string
  content: string
  /** daemon = canonical user prompt; echo = Runtime 回显 */
  source: 'daemon' | 'echo'
  occurredAt?: number
}

// ─── Text / Thinking ───────────────────────────────────────────────────

export interface TextBlock {
  type: 'text'
  id: string
  content: string
  occurredAt?: number
}

export interface ThinkingBlock {
  type: 'thinking'
  id: string
  content: string
  occurredAt?: number
}

// ─── Tool Use ──────────────────────────────────────────────────────────

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  /** Anthropic tool_use_id（用于 tool_result 匹配） */
  toolUseId?: string
  toolName: string
  input: string
  result?: string
  /** tool_result 的 is_error 字段 */
  isError?: boolean
  /** 转后台（promoted）的工具：结构化状态，前端不解析正文判断"还在跑" */
  toolStatus?: 'running'
  isRunning: boolean
  elapsedSeconds?: number
  /** 从 tool_result content 中提取的图片 data URL */
  imageUrls?: string[]
  occurredAt?: number
}

// ─── Subagent ──────────────────────────────────────────────────────────

/** Sub-agent 运行状态 */
export type SubagentStatus = 'running' | 'completed' | 'failed'

/** 子代理最近一条 task_progress 的可见摘要。 */
export interface SubagentProgress {
  description: string
  toolName?: string
  toolUses: number
  durationMs: number
}

/** SubagentBlock 内部的 block 类型（不含 user_message，不递归 subagent） */
export type SubBlock = TextBlock | ThinkingBlock | ToolUseBlock | SystemBlock

export interface SubagentBlock {
  type: 'subagent'
  id: string
  /** Anthropic tool_use_id，用于匹配子代理消息 */
  toolUseId: string
  description: string
  status: SubagentStatus
  /** task_progress 持续覆盖更新，避免把每次进度变成一张系统卡。 */
  progress?: SubagentProgress
  /** 子代理内部消息 */
  blocks: SubBlock[]
  /** 从 tool_result 提取的 agentId */
  agentId?: string
  occurredAt?: number
}

// ─── System（兜底） ────────────────────────────────────────────────────

export interface SystemBlock {
  type: 'system'
  id: string
  variant: 'info' | 'error' | 'warning'
  /** 单行摘要 */
  headline: string
  /** 展开后的详细内容（JSON） */
  detail?: string
  occurredAt?: number
}

// ─── Union ─────────────────────────────────────────────────────────────

export type ContentBlock =
  | UserMessageBlock
  | TextBlock
  | ThinkingBlock
  | ToolUseBlock
  | SubagentBlock
  | SystemBlock

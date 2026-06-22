/**
 * 对话页面类型定义
 */

/** 审批状态 */
export type ApprovalStatus = 'pending' | 'approved' | 'denied'

/** Sub-agent 运行状态 */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped'

/** Plan 审批 Block（ExitPlanMode 专用） */
export interface PlanBlock {
  type: 'plan'
  id: string
  plan: string
  planFilePath?: string
  status: ApprovalStatus
}

/** 通用权限审批 Block（Bash / Edit / Write 等工具） */
export interface PermissionBlock {
  type: 'permission'
  id: string
  toolName: string
  displayName?: string
  description?: string
  input: string
  suggestions?: string
  status: ApprovalStatus
  toolUseID: string
}

/** Sub-agent Block（由 tool_use(Agent) 驱动创建与完成） */
export interface SubagentBlock {
  type: 'subagent'
  id: string
  /** tool_use(Agent) block 的 Anthropic id — SubagentBlock 的唯一标识 */
  toolUseId: string
  description: string
  prompt?: string
  status: SubagentStatus
  /** subagent 内部消息（user text、assistant thinking/text） */
  blocks: ContentBlock[]
  /** 从 tool_result.content 提取的 SDK 内部 agentId */
  agentId?: string
  summary?: string
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
}

export interface EventBlock {
  type: 'event'
  id: string
  content: string
}

/** assistant 消息的内容块 */
export type ContentBlock =
  | TextBlock
  | ThinkingBlock
  | ToolUseBlock
  | PlanBlock
  | PermissionBlock
  | AskUserQuestionBlock
  | SubagentBlock
  | ElicitationBlock
  | EventBlock

export interface TextBlock {
  type: 'text'
  id: string
  content: string
}

export interface ThinkingBlock {
  type: 'thinking'
  id: string
  content: string
}

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  /** Anthropic tool_use_id（用于 tool_result 匹配） */
  toolUseId?: string
  toolName: string
  input: string
  result?: string
  /** tool_result 的 is_error 字段：true=错误，false/undefined=成功 */
  isError?: boolean
  isRunning: boolean
  elapsedSeconds?: number
  /** 从 tool_result content 中提取的图片 data URL（用于 UI 显示） */
  imageUrls?: string[]
}

/** AskUserQuestion 工具 Block（agent 向用户提问，需选择答案） */
export interface AskUserQuestionBlock {
  type: 'ask_user_question'
  id: string
  questions: AskUserQuestion[]
  answers: Record<string, string>
  status: ApprovalStatus
}

/** AskUserQuestion 的单个问题 */
export interface AskUserQuestion {
  question: string
  header: string
  options: Array<{ label: string; description: string; preview?: string }>
  multiSelect: boolean
}

/** Elicitation 回调 Block（用户输入请求） */
export interface ElicitationBlock {
  type: 'elicitation'
  id: string
  request: unknown
  status: ApprovalStatus
  response?: string
}

/** 对话轮次 — 由 chat-state-machine 生成与维护 */
export type {
  AssistantResponse,
  Turn,
  UserInput,
} from '@/services/chat-state-machine/types.js'

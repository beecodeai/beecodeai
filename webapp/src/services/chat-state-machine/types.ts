/**
 * 状态机数据模型 — Re-export from chat-agent-data
 *
 * 数据模型拆分为：
 * - SessionData: session-scoped 对话数据（turns、状态等）
 * - StateMachineContext: session-scoped 状态机上下文（流式处理临时状态）
 */
export type {
  AssistantResponse,
  PendingPermission,
  SessionData,
  StateMachineContext,
  Turn,
  UserInput,
} from '@/services/chat-agent-data.js'

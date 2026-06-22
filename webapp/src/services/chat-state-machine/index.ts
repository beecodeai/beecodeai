/**
 * Chat 状态机入口 — applyEvent 只做路由，业务逻辑在各 handler 中。
 *
 * 所有 handler 操作 SessionData + StateMachineContext（Zustand store 的 Immer draft）。
 */
import type { SDKMessage } from '@/lib/schemas/messages.js'
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { handleAssistantMessage } from './handlers/assistant-handler.js'
import { handleRateLimit } from './handlers/rate-limit-handler.js'
import { handleResultMessage } from './handlers/result-handler.js'
import { handleStreamEvent } from './handlers/stream-handler.js'
import { handlePromptSuggestion } from './handlers/suggestion-handler.js'
import { handleSystemMessage } from './handlers/system-handler.js'
import { handleToolProgress } from './handlers/tool-handler.js'
import { handleUserMessage } from './handlers/user-handler.js'

// Re-export factory functions
export { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'

type EventHandler = (
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
) => void

const eventHandlers: Record<string, EventHandler> = {
  user: handleUserMessage,
  assistant: handleAssistantMessage,
  result: handleResultMessage,
  stream_event: handleStreamEvent,
  system: handleSystemMessage,
  tool_progress: handleToolProgress,
  rate_limit_event: handleRateLimit,
  prompt_suggestion: handlePromptSuggestion,
}

/** 应用单个 SDKMessage 到 SessionData + StateMachineContext（只做路由） */
export function applyEvent(msg: SDKMessage, session: SessionData, ctx: StateMachineContext): void {
  const handler = eventHandlers[(msg as { type: string }).type]
  if (!handler) return
  handler(msg as unknown as Record<string, unknown>, session, ctx)
}

/** 从 Event Log 构建状态（用于历史回放 / 测试） */
export function buildStateFromEvents(messages: SDKMessage[]): SessionData {
  const session = createInitialSessionData('')
  const ctx = createInitialSMContext()
  for (const msg of messages) applyEvent(msg, session, ctx)
  return session
}

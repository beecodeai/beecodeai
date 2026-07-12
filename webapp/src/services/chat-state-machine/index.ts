/**
 * Chat 状态机入口 — V4 flat block 模型
 *
 * applyEvent 只做路由，业务逻辑在各 handler 中。
 * 所有 handler 操作 SessionData.blocks + StateMachineContext。
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { handleAssistantMessage } from './handlers/assistant-handler.js'
import { handleResultMessage } from './handlers/result-handler.js'
import { handleStreamEvent } from './handlers/stream-handler.js'
import { handleSystemMessage } from './handlers/system-handler.js'
import { handleToolProgress } from './handlers/tool-handler.js'
import { handleUserMessage } from './handlers/user-handler.js'
import { handleUserPrompt } from './handlers/user-prompt-handler.js'

// Re-export factory functions
export { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'

type EventHandler = (
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
) => void

/** SessionTerminated → SystemBlock */
function handleSessionTerminated(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const data = msg.data as
    | { reason?: string; error?: { code: string; message: string } }
    | undefined
  const reason = data?.reason ?? 'closed'
  const err = data?.error
  const headline =
    reason === 'dead' ? `会话终止 · ${err?.code ?? 'UNKNOWN'}: ${err?.message ?? ''}` : '会话已关闭'
  session.blocks.push({
    type: 'system',
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    variant: reason === 'dead' ? 'error' : 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}

const eventHandlers: Record<string, EventHandler> = {
  user_prompt: handleUserPrompt as EventHandler,
  user: handleUserMessage,
  assistant: handleAssistantMessage,
  result: handleResultMessage,
  stream_event: handleStreamEvent,
  system: handleSystemMessage,
  tool_progress: handleToolProgress,
  SessionTerminated: handleSessionTerminated,
}

/** 将未知消息转为 SystemBlock(info) 兜底展示 */
function handleUnknown(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const msgType = (msg.type as string) || 'unknown'
  session.blocks.push({
    type: 'system',
    id: `sys-${Date.now()}`,
    variant: 'info',
    headline: `${msgType}${msg.subtype ? `/${msg.subtype}` : ''}`,
    detail: JSON.stringify(msg, null, 2),
  })
}

/** 应用单个 event 到 SessionData + StateMachineContext（只做路由） */
export function applyEvent(
  msg: SDKMessage | { type: string; text?: string },
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const type = (msg as { type: string }).type
  const handler = eventHandlers[type] ?? handleUnknown
  handler(msg as unknown as Record<string, unknown>, session, ctx)
}

/** 从 Event Log 构建状态（用于历史回放 / 测试） */
export function buildStateFromEvents(messages: SDKMessage[]): SessionData {
  const session = createInitialSessionData('')
  const ctx = createInitialSMContext()
  for (const msg of messages) applyEvent(msg, session, ctx)
  return session
}

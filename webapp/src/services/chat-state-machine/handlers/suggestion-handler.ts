/**
 * prompt_suggestion 消息处理器 — 更新 suggestedPrompt 字段。
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handlePromptSuggestion(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const suggestion = msg.suggestion as string | undefined
  if (typeof suggestion === 'string') {
    session.suggestedPrompt = suggestion
  }
}

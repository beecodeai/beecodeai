/**
 * user_prompt 消息处理器 — V4 seq-based IDs
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleUserPrompt(
  msg: { type: 'user_prompt'; text: string; _seq?: number },
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  if (!msg.text) return
  const seq = msg._seq ?? 0
  session.blocks.push({
    type: 'user_message',
    id: `user:${seq}`,
    content: msg.text,
    source: 'daemon',
  })
}

/**
 * user_prompt 消息处理器 — V4
 *
 * Daemon writeUserPrompt 产出的独立 StreamEvent。
 * 直接创建 UserMessageBlock(source='daemon') 追加到 blocks 列表。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { UserMessageBlock } from '@/types/chat.js'

export function handleUserPrompt(
  msg: { type: 'user_prompt'; text: string },
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  if (!msg.text) return

  const block: UserMessageBlock = {
    type: 'user_message',
    id: `um-${Date.now()}`,
    content: msg.text,
    source: 'daemon',
  }
  session.blocks.push(block)
}

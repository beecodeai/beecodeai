/**
 * tool_progress 消息处理器
 *
 * 根据 tool_use_id 找到对应的 tool_use block，更新 elapsedSeconds。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ToolUseBlock } from '@/types/chat.js'

export function handleToolProgress(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const toolUseId = msg.tool_use_id as string | undefined
  if (!toolUseId) return
  const elapsed = msg.elapsed_time_seconds as number | undefined
  if (typeof elapsed !== 'number') return
  for (let i = session.turns.length - 1; i >= 0; i--) {
    const blocks = session.turns[i].assistantResponse?.blocks
    if (!blocks) continue
    const target = blocks.find(
      (b) => b.type === 'tool_use' && (b as ToolUseBlock).toolUseId === toolUseId,
    ) as ToolUseBlock | undefined
    if (target) {
      target.elapsedSeconds = elapsed
      return
    }
  }
}

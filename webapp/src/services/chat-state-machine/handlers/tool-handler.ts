/**
 * tool_progress 消息处理器 — V4
 *
 * 根据 tool_use_id 找到对应的 ToolUseBlock，更新 elapsedSeconds。
 * 在 flat blocks 数组中搜索。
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

  for (let i = session.blocks.length - 1; i >= 0; i--) {
    const b = session.blocks[i]
    if (b.type === 'tool_use' && (b as ToolUseBlock).toolUseId === toolUseId) {
      ;(b as ToolUseBlock).elapsedSeconds = elapsed
      return
    }
  }
}

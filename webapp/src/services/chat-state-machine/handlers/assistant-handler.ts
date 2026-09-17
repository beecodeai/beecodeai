/**
 * assistant 消息处理器 — V4 seq-based IDs
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { SubagentBlock, ToolUseBlock } from '@/types/chat.js'
import { canonicalToolName } from '@/utils/tool-name.js'
import { blkId } from '../helpers.js'

type RawBlock = Record<string, unknown>

export function handleAssistantMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined

  // ── Subagent routing ──
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const message = msg.message as Record<string, unknown> | undefined
    const content = message?.content
    if (!Array.isArray(content)) return
    const idx = ctx.subagentMap.get(toolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as SubagentBlock
    for (let i = 0; i < content.length; i++) {
      const r = content[i] as RawBlock
      if (r.type === 'text')
        sb.blocks.push({ type: 'text', id: `sub:${seq}:${i}`, content: (r.text as string) || '' })
      else if (r.type === 'thinking')
        sb.blocks.push({
          type: 'thinking',
          id: `sub:${seq}:${i}`,
          content: (r.thinking as string) || '',
        })
    }
    return
  }

  // ── Main message ──
  const message = msg.message as Record<string, unknown> | undefined
  const messageId = message?.id as string | undefined
  const alreadyStreamed = !!(messageId && ctx.streamedMessageIds.has(messageId))
  ctx.activeBlockMap.clear()
  if (alreadyStreamed) return

  const content = message?.content
  if (!Array.isArray(content)) return

  for (let i = 0; i < content.length; i++) {
    const r = content[i] as RawBlock
    if (r.type === 'text') {
      session.blocks.push({
        type: 'text',
        id: blkId(seq!, String(i)),
        content: (r.text as string) || '',
      })
    } else if (r.type === 'thinking') {
      session.blocks.push({
        type: 'thinking',
        id: blkId(seq!, String(i)),
        content: (r.thinking as string) || '',
      })
    } else if (r.type === 'tool_use') {
      const id = blkId(seq!, String(i))
      const toolUseId = r.id as string | undefined
      if (toolUseId) ctx.toolUseIdMap.set(toolUseId, id)
      session.blocks.push({
        type: 'tool_use',
        id,
        toolUseId,
        toolName: canonicalToolName((r.name as string) || 'unknown'),
        input: JSON.stringify(r.input ?? {}, null, 2),
        isRunning: true,
      } as ToolUseBlock)
      if (r.name === 'Agent') {
        const sa: SubagentBlock = {
          type: 'subagent',
          id: `subagent:${seq}:${i}`,
          toolUseId: toolUseId ?? '',
          description: ((r.input as Record<string, unknown>)?.description as string) || '',
          status: 'running',
          blocks: [],
        }
        ctx.subagentMap.set(sa.toolUseId, session.blocks.length)
        session.blocks.push(sa)
      }
    }
  }
}

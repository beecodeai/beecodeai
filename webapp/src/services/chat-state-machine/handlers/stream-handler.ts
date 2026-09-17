/**
 * stream_event 处理器 — V4 seq-based IDs
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat.js'
import { canonicalToolName } from '@/utils/tool-name.js'
import { findBlockById } from '../helpers.js'

type RawEvent = Record<string, unknown>

export function handleStreamEvent(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const event = msg.event as RawEvent | undefined
  if (!event) return

  // Subagent stream_event → route to SubagentBlock.blocks
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const idx = ctx.subagentMap.get(toolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as import('@/types/chat.js').SubagentBlock
    const index = event.index as number
    const eventType = event.type as string
    const mapKey = `${toolUseId}:${index}`

    if (eventType === 'message_start') return

    if (eventType === 'content_block_start') {
      const cb = event.content_block as RawEvent | undefined
      const id = `sub:${seq}`
      if (cb?.type === 'text') {
        sb.blocks.push({ type: 'text', id, content: '' })
        ctx.subagentActiveBlockMap.set(mapKey, id)
      } else if (cb?.type === 'thinking') {
        sb.blocks.push({ type: 'thinking', id, content: '' })
        ctx.subagentActiveBlockMap.set(mapKey, id)
      }
      return
    }

    if (eventType === 'content_block_delta') {
      const delta = event.delta as RawEvent | undefined
      if (!delta) return
      const blockId = ctx.subagentActiveBlockMap.get(mapKey)
      if (!blockId) return
      const block = sb.blocks.find((b) => b.id === blockId)
      if (!block) return
      if (delta.type === 'text_delta' && block.type === 'text') {
        ;(block as unknown as { content: string }).content += (delta.text as string) || ''
      } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
        ;(block as unknown as { content: string }).content += (delta.thinking as string) || ''
      }
      return
    }

    if (eventType === 'content_block_stop') {
      ctx.subagentActiveBlockMap.delete(mapKey)
    }
    return
  }

  const eventType = event.type as string

  if (eventType === 'message_start') {
    const messageId = (event.message as RawEvent | undefined)?.id as string | undefined
    if (messageId) ctx.streamedMessageIds.add(messageId)
    return
  }

  const index = event.index as number

  if (eventType === 'content_block_start') {
    if (ctx.activeBlockMap.has(index)) return
    const cb = event.content_block as RawEvent | undefined
    if (!cb) return

    const id = `blk:${seq!}:${index}`
    let block: ContentBlock | null = null
    if (cb.type === 'text') {
      block = { type: 'text', id, content: '' }
    } else if (cb.type === 'thinking') {
      block = { type: 'thinking', id, content: '' }
    } else if (cb.type === 'tool_use') {
      const toolUseId = cb.id as string | undefined
      if (toolUseId) ctx.toolUseIdMap.set(toolUseId, id)
      block = {
        type: 'tool_use',
        id,
        toolUseId,
        toolName: canonicalToolName((cb.name as string) || 'unknown'),
        input: '',
        isRunning: true,
      }
    }
    if (!block) return
    ctx.activeBlockMap.set(index, id)
    session.blocks.push(block)
    // Agent tool_use → SubagentBlock
    if (cb.type === 'tool_use' && (cb.name as string) === 'Agent') {
      const toolUseId = cb.id as string
      const input = cb.input as Record<string, unknown> | undefined
      const sa: import('@/types/chat.js').SubagentBlock = {
        type: 'subagent',
        id: `subagent:${seq!}:${index}`,
        toolUseId,
        description: (input?.description as string) || '',
        status: 'running',
        blocks: [],
      }
      ctx.subagentMap.set(toolUseId, session.blocks.length)
      session.blocks.push(sa)
    }
    return
  }

  if (eventType === 'content_block_delta') {
    const delta = event.delta as RawEvent | undefined
    if (!delta) return
    const blockId = ctx.activeBlockMap.get(index)
    if (!blockId) return
    const block = findBlockById(session.blocks, blockId)
    if (!block) return
    if (delta.type === 'text_delta' && block.type === 'text') {
      ;(block as unknown as { content: string }).content += (delta.text as string) || ''
    } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
      ;(block as unknown as { content: string }).content += (delta.thinking as string) || ''
    } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
      ;(block as unknown as { input: string }).input += (delta.partial_json as string) || ''
    }
    return
  }

  if (eventType === 'content_block_stop') {
    const blockId = ctx.activeBlockMap.get(index)
    if (blockId) {
      const block = findBlockById(session.blocks, blockId)
      if (block && block.type === 'tool_use' && (block as unknown as { input: string }).input) {
        const tu = block as unknown as { input: string }
        try {
          tu.input = JSON.stringify(JSON.parse(tu.input), null, 2)
        } catch {
          /* keep partial */
        }
      }
    }
    ctx.activeBlockMap.delete(index)
  }
}

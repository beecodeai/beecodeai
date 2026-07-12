/**
 * stream_event 处理器 — V4 flat block 模型
 *
 * message_start → 记录 messageId 去重
 * content_block_start → 创建 block，记录 index→blockId
 * content_block_delta → 累加 text/thinking/input_json_delta
 * content_block_stop → 清理映射
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat.js'
import { findBlockById } from '../helpers.js'

type RawEvent = Record<string, unknown>

export function handleStreamEvent(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const event = msg.event as RawEvent | undefined
  if (!event) return

  // Subagent stream_event: route block to SubagentBlock.blocks
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const idx = ctx.subagentMap.get(toolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as import('@/types/chat.js').SubagentBlock
    const eventType = event.type as string
    if (eventType === 'message_start') return // skip for subagent
    if (eventType === 'content_block_start') {
      const cb = event.content_block as RawEvent | undefined
      if (cb?.type === 'text') sb.blocks.push({ type: 'text', id: `st-${Date.now()}`, content: '' })
      else if (cb?.type === 'thinking')
        sb.blocks.push({ type: 'thinking', id: `st-${Date.now()}`, content: '' })
    }
    return
  }
  if (!event) return
  const eventType = event.type as string

  if (eventType === 'message_start') {
    const message = event.message as RawEvent | undefined
    const messageId = message?.id as string | undefined
    if (messageId) ctx.streamedMessageIds.add(messageId)
    return
  }

  const index = event.index as number

  if (eventType === 'content_block_start') {
    if (ctx.activeBlockMap.has(index)) return
    const cb = event.content_block as RawEvent | undefined
    if (!cb) return

    let block: ContentBlock | null = null
    if (cb.type === 'text') {
      block = { type: 'text', id: `txt-${Date.now()}`, content: '' }
    } else if (cb.type === 'thinking') {
      block = { type: 'thinking', id: `thk-${Date.now()}`, content: '' }
    } else if (cb.type === 'tool_use') {
      const id = `tu-${Date.now()}`
      const toolUseId = cb.id as string | undefined
      if (toolUseId) ctx.toolUseIdMap.set(toolUseId, id)
      block = {
        type: 'tool_use',
        id,
        toolUseId,
        toolName: (cb.name as string) || 'unknown',
        input: '',
        isRunning: true,
      }
    }
    if (!block) return

    ctx.activeBlockMap.set(index, block.id)
    session.blocks.push(block)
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
          // keep partial string
        }
      }
    }
    ctx.activeBlockMap.delete(index)
  }
}

/**
 * stream_event 处理器
 *
 * message_start         → 记录 message.id 以便去重最终的 assistant snapshot
 * content_block_start   → 创建新 block，记录 index→blockId 映射
 * content_block_delta   → 通过 index 找到 block，累加 content / input
 * content_block_stop    → 删除 index 映射
 *
 * Subagent 隔离：parent_tool_use_id 非 null 的事件来自子代理，跳过。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat.js'
import { buildStreamStartBlock } from '../block-builder.js'
import { ensureAssistantResponse, getOrCreateCurrentTurn } from '../helpers.js'

type RawEvent = Record<string, unknown>

function findBlock(session: SessionData, blockId: string): ContentBlock | undefined {
  for (let i = session.turns.length - 1; i >= 0; i--) {
    const blocks = session.turns[i].assistantResponse?.blocks
    const found = blocks?.find((b) => b.id === blockId)
    if (found) return found
  }
  return undefined
}

export function handleStreamEvent(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  if (msg.parent_tool_use_id != null) return

  const event = msg.event as RawEvent | undefined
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
    // M1: 同一 index 已有活跃 block 时，忽略重复 start 以避免丢失已累积的 partial 内容。
    if (ctx.activeBlockMap.has(index)) return
    const cb = event.content_block as RawEvent | undefined
    if (!cb) return
    const block = buildStreamStartBlock(cb, session, ctx)
    if (!block) return
    ctx.activeBlockMap.set(index, block.id)
    const turn = getOrCreateCurrentTurn(session, ctx)
    ensureAssistantResponse(turn, session, ctx).blocks.push(block)
    return
  }

  if (eventType === 'content_block_delta') {
    const delta = event.delta as RawEvent | undefined
    if (!delta) return
    const blockId = ctx.activeBlockMap.get(index)
    if (!blockId) return
    const block = findBlock(session, blockId)
    if (!block) return
    if (delta.type === 'text_delta' && block.type === 'text') {
      block.content += (delta.text as string) || ''
    } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
      block.content += (delta.thinking as string) || ''
    } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
      block.input += (delta.partial_json as string) || ''
    }
    return
  }

  if (eventType === 'content_block_stop') {
    // M2: tool_use 流结束时尝试将累积的 partial_json 解析后 pretty-print，
    // 使其展示格式与 buildContentBlock 输出一致；解析失败时保留原 string。
    const blockId = ctx.activeBlockMap.get(index)
    if (blockId) {
      const block = findBlock(session, blockId)
      if (block && block.type === 'tool_use' && block.input) {
        try {
          const parsed = JSON.parse(block.input)
          block.input = JSON.stringify(parsed, null, 2)
        } catch (e) {
          // 保留原 partial string
          console.warn(
            '[StreamHandler] JSON.parse for tool_use pretty-print failed (non-critical):',
            e,
          )
        }
      }
    }
    ctx.activeBlockMap.delete(index)
  }
}

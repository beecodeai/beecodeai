/**
 * assistant 完整消息处理器
 *
 * 将 message.content 转换为 ContentBlock[]，追加到当前 turn 的 assistantResponse。
 * 不做事件合并 —— 多条连续 assistant 消息追加到同一个 turn。
 *
 * Subagent 路由：parent_tool_use_id 非 null 的消息来自子代理，
 *   提取 content blocks 存入 data.subagentBuffers 供 SubagentBlock 消费。
 * 流去重：若 message.id 已经在 stream_event 中累积过，则跳过 push（避免双源重复）。
 * activeBlockMap 清理：完整 assistant 消息抵达即视为该消息流期结束，清空映射，
 * 防止迟到的 delta 写入旧 block（M5）。
 *
 * SubagentBlock 创建：遇到 tool_use(Agent) 时，在 ToolUseBlock 之后创建 SubagentBlock，
 * 并 drain 对应 buffer 中已收集的 subagent 消息。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { SubagentBlock } from '@/types/chat.js'
import { buildContentBlock } from '../block-builder.js'
import { ensureAssistantResponse, getOrCreateCurrentTurn, nextId } from '../helpers.js'

type RawBlock = Record<string, unknown>

/** 将 subagent 消息的 content blocks 转换为 ContentBlock[] 存入 buffer */
function bufferSubagentContent(
  message: Record<string, unknown>,
  toolUseId: string,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const content = message?.content
  if (!Array.isArray(content)) return
  let buffer = ctx.subagentBuffers.get(toolUseId)
  if (!buffer) {
    buffer = []
    ctx.subagentBuffers.set(toolUseId, buffer)
  }
  for (const raw of content) {
    const block = buildContentBlock(raw as RawBlock, session, ctx)
    if (block) buffer.push(block)
  }
}

/** drain 缓冲区内容到 SubagentBlock.blocks，清空缓冲区 */
function drainSubagentBuffer(
  subagentBlock: SubagentBlock,
  toolUseId: string,
  ctx: StateMachineContext,
): void {
  const buffered = ctx.subagentBuffers.get(toolUseId)
  if (buffered && buffered.length > 0) {
    subagentBlock.blocks.push(...buffered)
    ctx.subagentBuffers.delete(toolUseId)
  }
}

export function handleAssistantMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  // Subagent isolation: messages emitted from inside a task() tool call carry
  // a non-null parent_tool_use_id. Route content to subagentBuffers.
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const message = msg.message as Record<string, unknown> | undefined
    if (message) bufferSubagentContent(message, toolUseId, session, ctx)
    return
  }

  const message = msg.message as Record<string, unknown> | undefined
  const messageId = message?.id as string | undefined
  const alreadyStreamed = !!(messageId && ctx.streamedMessageIds.has(messageId))

  // 无论 dedup 与否，完整 assistant 消息都视为流期结束
  ctx.activeBlockMap.clear()

  if (alreadyStreamed) return

  const content = message?.content
  if (!Array.isArray(content)) return

  const turn = getOrCreateCurrentTurn(session, ctx)
  const response = ensureAssistantResponse(turn, session, ctx)

  for (const raw of content) {
    const block = buildContentBlock(raw as RawBlock, session, ctx)
    if (block) {
      response.blocks.push(block)
      // Agent tool_use → 创建 SubagentBlock
      if (raw.type === 'tool_use' && (raw as RawBlock).name === 'Agent') {
        const toolUseId = (raw as RawBlock).id as string
        const input = (raw as RawBlock).input as Record<string, unknown> | undefined
        const subagentBlock: SubagentBlock = {
          type: 'subagent',
          id: nextId(ctx, 'blk'),
          toolUseId,
          description: (input?.description as string) || '',
          prompt: input?.prompt as string | undefined,
          status: 'running',
          blocks: [],
        }
        drainSubagentBuffer(subagentBlock, toolUseId, ctx)
        response.blocks.push(subagentBlock)
      }
    }
  }
}

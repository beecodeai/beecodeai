/**
 * Block Builder — 从 SDK content block 构建前端 ContentBlock
 *
 * tool_use 块会把 Anthropic tool_use_id 注册到 ctx.toolUseIdMap，
 * 供后续 tool_result 回填使用。
 *
 * 设计：仅当 block 类型被识别后才调用 nextId 分配 ID，
 * 未知类型直接返回 null 而不消耗 idCounter 槽位。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { ContentBlock, ToolUseBlock } from '@/types/chat.js'
import { nextId } from './helpers.js'

type RawBlock = Record<string, unknown>

function registerToolUse(
  raw: RawBlock,
  blockId: string,
  ctx: StateMachineContext,
): string | undefined {
  const aid = raw.id as string | undefined
  if (aid) ctx.toolUseIdMap.set(aid, blockId)
  return aid
}

function buildToolUse(raw: RawBlock, ctx: StateMachineContext, input: string): ToolUseBlock {
  const blockId = nextId(ctx, 'blk')
  const toolUseId = registerToolUse(raw, blockId, ctx)
  return {
    type: 'tool_use',
    id: blockId,
    toolUseId,
    toolName: (raw.name as string) || 'unknown',
    input,
    isRunning: true,
  }
}

/** 从完整内容块构建 ContentBlock（assistant 完整消息用） */
export function buildContentBlock(
  raw: RawBlock,
  _session: SessionData,
  ctx: StateMachineContext,
): ContentBlock | null {
  if (raw.type === 'text') {
    return { type: 'text', id: nextId(ctx, 'blk'), content: (raw.text as string) || '' }
  }
  if (raw.type === 'thinking') {
    return { type: 'thinking', id: nextId(ctx, 'blk'), content: (raw.thinking as string) || '' }
  }
  if (raw.type === 'tool_use') {
    return buildToolUse(raw, ctx, JSON.stringify(raw.input ?? {}, null, 2))
  }
  return null
}

/** 从流式 content_block_start 构建初始 ContentBlock（内容为空，后续 delta 填充） */
export function buildStreamStartBlock(
  raw: RawBlock,
  _session: SessionData,
  ctx: StateMachineContext,
): ContentBlock | null {
  if (raw.type === 'text') {
    return { type: 'text', id: nextId(ctx, 'blk'), content: '' }
  }
  if (raw.type === 'thinking') {
    return { type: 'thinking', id: nextId(ctx, 'blk'), content: '' }
  }
  if (raw.type === 'tool_use') {
    return buildToolUse(raw, ctx, '')
  }
  return null
}

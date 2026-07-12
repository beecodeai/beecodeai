/**
 * assistant 消息处理器 — V4 flat block 模型
 *
 * 将 message.content 转换为 ContentBlock[]，直接追加到 session.blocks。
 * 不再有 Turn/AssistantResponse 概念。
 *
 * Tool_use(Agent) → SubagentBlock 创建。
 * 子代理消息 (parent_tool_use_id) → 路由到 SubagentBlock.blocks。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { SubagentBlock, ToolUseBlock } from '@/types/chat.js'

type RawBlock = Record<string, unknown>

function buildTextBlock(raw: RawBlock, _ctx: StateMachineContext) {
  return { type: 'text' as const, id: `txt-${Date.now()}`, content: (raw.text as string) || '' }
}

function buildThinkingBlock(raw: RawBlock, _ctx: StateMachineContext) {
  return {
    type: 'thinking' as const,
    id: `thk-${Date.now()}`,
    content: (raw.thinking as string) || '',
  }
}

function buildToolUseBlock(raw: RawBlock, ctx: StateMachineContext): ToolUseBlock {
  const id = `tu-${Date.now()}`
  const toolUseId = raw.id as string | undefined
  if (toolUseId) ctx.toolUseIdMap.set(toolUseId, id)
  return {
    type: 'tool_use',
    id,
    toolUseId,
    toolName: (raw.name as string) || 'unknown',
    input: JSON.stringify(raw.input ?? {}, null, 2),
    isRunning: true,
  }
}

function buildSubagentBlock(
  raw: RawBlock,
  ctx: StateMachineContext,
  session: SessionData,
): SubagentBlock | null {
  const toolUseId = raw.id as string | undefined
  if (!toolUseId) return null
  const input = raw.input as Record<string, unknown> | undefined
  const block: SubagentBlock = {
    type: 'subagent',
    id: `sa-${Date.now()}`,
    toolUseId,
    description: (input?.description as string) || '',
    status: 'running',
    blocks: [],
  }
  // 注册到 subagentMap 供后续子代理消息路由
  const idx = session.blocks.length
  ctx.subagentMap.set(toolUseId, idx)
  return block
}

export function handleAssistantMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  // ── Subagent routing ──
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const message = msg.message as Record<string, unknown> | undefined
    const content = message?.content
    if (!Array.isArray(content)) return

    const idx = ctx.subagentMap.get(toolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as SubagentBlock

    for (const raw of content) {
      const r = raw as RawBlock
      if (r.type === 'text') sb.blocks.push(buildTextBlock(r, ctx))
      else if (r.type === 'thinking') sb.blocks.push(buildThinkingBlock(r, ctx))
    }
    return
  }

  // ── Main message ──
  const message = msg.message as Record<string, unknown> | undefined
  const messageId = message?.id as string | undefined
  const alreadyStreamed = !!(messageId && ctx.streamedMessageIds.has(messageId))

  // 完整 assistant 消息抵达 → 流期结束
  ctx.activeBlockMap.clear()

  if (alreadyStreamed) return

  const content = message?.content
  if (!Array.isArray(content)) return

  for (const raw of content) {
    const r = raw as RawBlock
    if (r.type === 'text') {
      session.blocks.push(buildTextBlock(r, ctx))
    } else if (r.type === 'thinking') {
      session.blocks.push(buildThinkingBlock(r, ctx))
    } else if (r.type === 'tool_use') {
      const tu = buildToolUseBlock(r, ctx)
      session.blocks.push(tu)
      // Agent tool_use → SubagentBlock
      if (r.name === 'Agent') {
        const sa = buildSubagentBlock(r, ctx, session)
        if (sa) {
          // 更新 subagentMap index（因为 push 后 index 可能变化）
          ctx.subagentMap.set(sa.toolUseId, session.blocks.length)
          session.blocks.push(sa)
        }
      }
    }
  }
}

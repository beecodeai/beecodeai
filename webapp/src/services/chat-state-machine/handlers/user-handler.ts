/**
 * user 消息处理器 — V4 flat block 模型
 *
 * - Runtime echo (text) → UserMessageBlock(source='echo')
 * - tool_result → 回填 ToolUseBlock / SubagentBlock
 * - 子代理消息 (parent_tool_use_id) → 路由到 SubagentBlock
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { nextId } from '@/services/chat-agent-data.js'
import type { SubagentBlock, ToolUseBlock, UserMessageBlock } from '@/types/chat.js'
import { findSubagentIndex, findToolUseBlock } from '../helpers.js'

type RawBlock = Record<string, unknown>

function extractText(content: RawBlock[]): string {
  return content
    .filter((b) => b.type === 'text')
    .map((b) => (b.text as string) || '')
    .join('')
}

/** 从 tool_result content 中提取图片 data URL */
function extractImageUrlsFromToolResult(rawContent: unknown): string[] {
  if (!Array.isArray(rawContent)) return []
  const urls: string[] = []
  for (const block of rawContent) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as RawBlock
    if (b.type === 'image') {
      const source = b.source as RawBlock | undefined
      if (source?.type === 'base64' && source.data && source.media_type) {
        urls.push(`data:${source.media_type};base64,${source.data}`)
      }
    }
  }
  return urls
}

/** 从 tool_result content 中提取 agentId */
function extractAgentId(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (typeof block === 'object' && block !== null && (block as RawBlock).type === 'text') {
      const text = (block as RawBlock).text as string | undefined
      if (text) {
        const match = text.match(/agentId:\s*([a-f0-9]+)/)
        if (match) return match[1]
      }
    }
  }
  return undefined
}

/** 回填 ToolUseBlock */
function backfillToolResult(block: RawBlock, session: SessionData): void {
  const toolUseId = block.tool_use_id as string | undefined
  if (!toolUseId) return

  const rawContent = block.content
  const resultContent =
    typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent, null, 2)

  const target = findToolUseBlock(session.blocks, toolUseId) as ToolUseBlock | undefined
  if (target) {
    target.result = resultContent
    target.isError = block.is_error === true
    target.isRunning = false
    const imageUrls = extractImageUrlsFromToolResult(rawContent)
    if (imageUrls.length > 0) target.imageUrls = imageUrls
  }
}

/** 完成 SubagentBlock */
function completeSubagentBlock(
  toolUseId: string,
  rawContent: unknown,
  isError: boolean,
  session: SessionData,
): void {
  const idx = findSubagentIndex(session.blocks, toolUseId)
  if (idx < 0) return
  const sb = session.blocks[idx] as SubagentBlock
  sb.status = isError ? 'failed' : 'completed'
  const agentId = extractAgentId(rawContent)
  if (agentId) sb.agentId = agentId
}

export function handleUserMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const parentToolUseId = msg.parent_tool_use_id as string | undefined

  // ── Subagent routing ──
  if (parentToolUseId != null) {
    // 路由子代理消息到 SubagentBlock
    const rawContent = (msg.message as RawBlock | undefined)?.content
    const content: RawBlock[] =
      typeof rawContent === 'string'
        ? [{ type: 'text', text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent
          : []

    // Check for tool_result within subagent context
    for (const block of content) {
      if (block.type === 'tool_result') {
        completeSubagentBlock(parentToolUseId, block.content, block.is_error === true, session)
        return
      }
    }

    // Route text/thinking to subagent buffer via subagentMap
    const idx = ctx.subagentMap.get(parentToolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as SubagentBlock
    for (const block of content) {
      if (block.type === 'text') {
        sb.blocks.push({
          type: 'text',
          id: `st-${nextId(ctx, 'blk')}`,
          content: (block.text as string) || '',
        })
      }
    }
    return
  }

  // ── Content extraction ──
  const rawContent = (msg.message as RawBlock | undefined)?.content
  const content: RawBlock[] =
    typeof rawContent === 'string'
      ? [{ type: 'text', text: rawContent }]
      : Array.isArray(rawContent)
        ? rawContent
        : []
  if (content.length === 0) return

  const text = extractText(content)

  // ── Interrupt / Skill markers ──
  const INTERRUPT_MARKER_TEXT = '[Request interrupted by user]'
  const SKILL_MARKER_PREFIX = 'Base directory for this skill:'

  if (text) {
    if (text.trim() === INTERRUPT_MARKER_TEXT) {
      // Interrupt marker → SystemBlock
      session.blocks.push({
        type: 'system',
        id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        variant: 'warning',
        headline: '用户中断',
      })
      return
    }

    if (text.trimStart().startsWith(SKILL_MARKER_PREFIX)) {
      session.blocks.push({
        type: 'text',
        id: `txt-${nextId(ctx, 'blk')}`,
        content: text,
      })
      return
    }

    // ── Runtime echo → UserMessageBlock(source='echo') ──
    const echoBlock: UserMessageBlock = {
      type: 'user_message',
      id: `um-${nextId(ctx, 'blk')}`,
      content: text,
      source: 'echo',
    }
    session.blocks.push(echoBlock)
  }

  // ── Tool result backfill ──
  for (const block of content) {
    if (block.type === 'tool_result') {
      backfillToolResult(block, session)
    }
  }
}

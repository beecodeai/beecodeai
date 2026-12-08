/**
 * user 消息处理器 — V4 seq-based IDs
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { SubagentBlock, ToolUseBlock, UserMessageBlock } from '@/types/chat.js'
import { unwrapToolResultEnvelope } from '@/utils/tool-result-parser.js'
import { blkId, findSubagentIndex, findToolUseBlock } from '../helpers.js'

type RawBlock = Record<string, unknown>

function extractText(content: RawBlock[]): string {
  return content
    .filter((b) => b.type === 'text')
    .map((b) => (b.text as string) || '')
    .join('')
}

function extractImageUrlsFromToolResult(rawContent: unknown): string[] {
  if (!Array.isArray(rawContent)) return []
  const urls: string[] = []
  for (const block of rawContent) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as RawBlock
    if (b.type === 'image') {
      const source = b.source as RawBlock | undefined
      if (source?.type === 'base64' && source.data && source.mediaType) {
        urls.push(`data:${source.mediaType};base64,${source.data}`)
      }
    }
  }
  return urls
}

function extractAgentId(content: unknown): string | undefined {
  // String content
  if (typeof content === 'string') {
    const m = content.match(/agentId:\s*([a-f0-9]+)/)
    return m ? m[1] : undefined
  }
  // Array of blocks
  if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'object' && block !== null && (block as RawBlock).type === 'text') {
        const text = (block as RawBlock).text as string | undefined
        if (text) {
          const m = text.match(/agentId:\s*([a-f0-9]+)/)
          if (m) return m[1]
        }
      }
    }
  }
  return undefined
}

function backfillToolResult(block: RawBlock, session: SessionData): void {
  const toolUseId = block.tool_use_id as string | undefined
  if (!toolUseId) return
  const rawContent = block.content
  const resultContent =
    typeof rawContent === 'string'
      ? unwrapToolResultEnvelope(rawContent)
      : JSON.stringify(rawContent, null, 2)
  const target = findToolUseBlock(session.blocks, toolUseId) as ToolUseBlock | undefined
  if (target) {
    target.result = resultContent
    target.isError = block.is_error === true
    // 旧消息没有该字段 → undefined，走原有 isError 分支（兼容回退）。
    target.toolStatus = block.tool_status === 'running' ? 'running' : undefined
    target.isRunning = false
    const imageUrls = extractImageUrlsFromToolResult(rawContent)
    if (imageUrls.length > 0) target.imageUrls = imageUrls
  }
}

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
  const seq = msg._seq as number | undefined
  const parentToolUseId = msg.parent_tool_use_id as string | undefined

  // ── Subagent routing ──
  if (parentToolUseId != null) {
    const rawContent = (msg.message as RawBlock | undefined)?.content
    const content: RawBlock[] =
      typeof rawContent === 'string'
        ? [{ type: 'text', text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent
          : []

    for (const block of content) {
      if (block.type === 'tool_result') {
        completeSubagentBlock(parentToolUseId, block.content, block.is_error === true, session)
        return
      }
    }

    const idx = ctx.subagentMap.get(parentToolUseId)
    if (idx === undefined) return
    const sb = session.blocks[idx] as SubagentBlock
    for (const block of content) {
      if (block.type === 'text') {
        sb.blocks.push({
          type: 'text',
          id: `sub:${seq!}`,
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
  const INTERRUPT_MARKER_TEXT = '[Request interrupted by user]'
  const SKILL_MARKER_PREFIX = 'Base directory for this skill:'

  if (text) {
    if (text.trim() === INTERRUPT_MARKER_TEXT) {
      session.blocks.push({
        type: 'system',
        id: `sys:${seq!}`,
        variant: 'warning',
        headline: '用户中断',
      })
      return
    }
    if (text.trimStart().startsWith(SKILL_MARKER_PREFIX)) {
      session.blocks.push({ type: 'text', id: blkId(seq!), content: text })
      return
    }
    const echoBlock: UserMessageBlock = {
      type: 'user_message',
      id: `user-echo:${seq!}`,
      content: text,
      source: 'echo',
    }
    session.blocks.push(echoBlock)
  }

  for (const block of content) {
    if (block.type === 'tool_result') {
      backfillToolResult(block, session)
      // Also complete SubagentBlock if this tool_result matches one
      const toolUseId = block.tool_use_id as string | undefined
      if (toolUseId)
        completeSubagentBlock(toolUseId, block.content, block.is_error === true, session)
    }
  }
}

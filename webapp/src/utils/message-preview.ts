/**
 * 消息列表预览生成 — V4 flat block 模型
 *
 * 从 SessionData.blocks 提取首页展示用的预览文本。
 */

import type { AgentChatData } from '@/services/chat-agent-data'
import type { ContentBlock } from '@/types/chat'
import { parseErrorMarker } from '@/utils/error-marker'
import { getToolSummary } from '@/utils/tool-summary'

/** 判断文本是否为系统内部消息 */
export function isSystemInternalText(content: string): boolean {
  const trimmed = content.trim()
  if (/^<[\w-]+>/.test(trimmed)) return true
  return false
}

/** 从 blocks 末尾提取一行预览文本 */
export function getLastBlockPreview(blocks: ContentBlock[]): string {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]

    if (block.type === 'text' && block.content) {
      const content = block.content.trim()
      if (!content) continue
      const errorMarker = parseErrorMarker(content)
      if (errorMarker.isError) return '发生错误'
      if (isSystemInternalText(content)) continue
      return content
    }

    if (block.type === 'tool_use') {
      return getToolSummary(block.toolName, block.input)
    }

    if (block.type === 'subagent') {
      return block.description || '[子代理]'
    }

    if (block.type === 'user_message') {
      return block.content.length > 60 ? `${block.content.slice(0, 60)}...` : block.content
    }
  }
  return ''
}

/** 从 agentsData 派生首页展示数据 */
export function derivePreview(data: AgentChatData | undefined) {
  if (!data)
    return { preview: '', lastModified: undefined as number | undefined, hasSession: false }

  const blocks = data.sessionData.blocks
  const hasSession = data.sessionData.sessionId !== null || blocks.length > 0

  // First user_message → preview text
  const firstUser = blocks.find((b) => b.type === 'user_message' && b.source === 'daemon')
  const preview = firstUser ? (firstUser as { content: string }).content : ''

  // Last block for lastModified
  const lastModified = undefined

  return { preview, lastModified, hasSession }
}

/**
 * 消息列表预览生成 — 从 AgentChatData 提取首页展示用的预览文本
 */

import type { AgentChatData } from '@/services/chat-agent-data'
import type { ContentBlock } from '@/types/chat'
import { parseErrorMarker } from '@/utils/error-marker'
import { getToolSummary } from '@/utils/tool-summary'

/** 判断文本是否为系统内部消息（XML 标签格式等），不适合作为预览展示 */
export function isSystemInternalText(content: string): boolean {
  const trimmed = content.trim()
  // XML 标签形式的系统消息，如 <command-name>/context</command-name>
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

      // 跳过错误标记格式的文本，展示友好的错误提示
      const errorMarker = parseErrorMarker(content)
      if (errorMarker.isError) {
        return '发生错误'
      }

      // 跳过 XML 标签形式的系统内部消息
      if (isSystemInternalText(content)) continue

      return content
    }

    if (block.type === 'tool_use') {
      // 使用工具摘要替代简单的 [toolName]
      return getToolSummary(block.toolName, block.input)
    }

    if (block.type === 'subagent') {
      return block.description || '[子代理]'
    }

    if (block.type === 'permission') {
      return block.displayName || block.description || '权限请求'
    }

    if (block.type === 'plan') {
      return block.plan.slice(0, 60).replace(/\n/g, ' ') || '执行计划'
    }

    if (block.type === 'ask_user_question') {
      return 'Agent 提问'
    }

    if (block.type === 'elicitation') {
      return '追问'
    }

    // thinking 和 event 被跳过
  }
  return ''
}

/** 从 agentsData 派生首页展示数据 */
export function derivePreview(data: AgentChatData | undefined) {
  if (!data)
    return { preview: '', lastModified: undefined as number | undefined, hasSession: false }

  const turns = data.sessionData.turns
  const firstPrompt = turns[0]?.userInput?.text ?? ''
  const lastTurn = turns[turns.length - 1]

  // 优先用最后一条 assistant 消息的预览，fallback 到 firstPrompt
  let preview = firstPrompt
  if (lastTurn?.assistantResponse?.blocks?.length) {
    const lastPreview = getLastBlockPreview(lastTurn.assistantResponse.blocks)
    if (lastPreview) preview = lastPreview
  }

  const lastModified = lastTurn?.assistantResponse?.completedAt ?? lastTurn?.createdAt
  const hasSession = data.sessionData.sessionId !== '' || turns.length > 0

  return { preview, lastModified, hasSession }
}

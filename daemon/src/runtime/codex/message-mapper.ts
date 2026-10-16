/**
 * App Server ThreadItem → RuntimeMessage 转换
 *
 * 将 codex app-server 的 thread/read 或 item/completed 产出的
 * ThreadItem 转换为 daemon 内部 RuntimeMessage 格式。
 *
 * ClaudeRuntime 不使用此模块（SDK 直出 SDKMessage）。
 *
 * 基于 codex-app-server-client 的 generated/stable/v2 类型定义。
 */

import type { RuntimeMessage } from '../types'

// ─── App Server 类型（从 codex-app-server-client 协议生成，camelCase）───
// 为避免直接依赖 generated 内部路径，在此声明我们需要的字段子集。

interface UserInput {
  type: string
  text?: string
}

interface FileUpdateChange {
  path: string
  kind: { type: 'add' | 'update' | 'delete'; move_path: string | null }
  diff: string
}

interface ThreadItemBase {
  type: string
  id: string
}

interface UserMessageItem extends ThreadItemBase {
  type: 'userMessage'
  content: UserInput[]
}

interface AgentMessageItem extends ThreadItemBase {
  type: 'agentMessage'
  text: string
}

interface ReasoningItem extends ThreadItemBase {
  type: 'reasoning'
  summary: string[]
  content: string[]
}

interface CommandExecutionItem extends ThreadItemBase {
  type: 'commandExecution'
  command: string
  aggregatedOutput: string | null
  exitCode: number | null
  status: string
}

interface FileChangeItem extends ThreadItemBase {
  type: 'fileChange'
  changes: FileUpdateChange[]
  status: string
}

interface McpToolCallItem extends ThreadItemBase {
  type: 'mcpToolCall'
  server: string
  tool: string
  arguments: unknown
  status: string
  result: { content: { type: string; text?: string }[] } | null
  error: { message: string } | null
}

interface WebSearchItem extends ThreadItemBase {
  type: 'webSearch'
  query: string
  action: { query: string } | null
}

interface PlanItem extends ThreadItemBase {
  type: 'plan'
  text: string
}

interface ContextCompactionItem extends ThreadItemBase {
  type: 'contextCompaction'
}

/** App Server ThreadItem 联合类型（我们需要的子集） */
export type AppServerThreadItem =
  | UserMessageItem
  | AgentMessageItem
  | ReasoningItem
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | WebSearchItem
  | PlanItem
  | ContextCompactionItem

// ─── helpers ──────────────────────────────────────────────────────────

/** 生成稳定的 tool_use id，由 ThreadItem id + 索引派生。前端靠此配对 replay。 */
function stableToolUseId(itemId: string, suffix: string): string {
  return `codex_tu_${itemId}_${suffix}`
}

function extractUserText(content: UserInput[]): string {
  return content
    .filter((c) => c.type === 'text' && c.text)
    .map((c) => c.text!)
    .join('\n')
}

// ─── item 转换 ────────────────────────────────────────────────────────

function convertCommandExecution(item: CommandExecutionItem): RuntimeMessage[] {
  const tuId = stableToolUseId(item.id, 'cmd')
  const isError = item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0)

  return [
    {
      type: 'tool_use',
      id: tuId,
      name: 'Bash',
      input: { command: item.command },
    },
    {
      type: 'tool_result',
      tool_use_id: tuId,
      content: item.aggregatedOutput ?? '',
      is_error: isError,
    },
  ]
}

function convertFileChange(item: FileChangeItem): RuntimeMessage[] {
  const msgs: RuntimeMessage[] = []

  for (const ch of item.changes) {
    // Map kind.type to a Claude-SDK-aligned tool name so users can see file
    // operations in the frontend (previously system/file_change was invisible).
    // add→Write, update→Edit, delete→Write (overwrite/remove)
    const toolName = ch.kind.type === 'add' ? 'Write' : ch.kind.type === 'delete' ? 'Write' : 'Edit'

    const tuId = stableToolUseId(item.id, ch.path)

    msgs.push({
      type: 'tool_use',
      id: tuId,
      name: toolName,
      input: { file_path: ch.path },
    })

    msgs.push({
      type: 'tool_result',
      tool_use_id: tuId,
      content: ch.diff,
      is_error: item.status === 'failed',
    })
  }

  return msgs
}

function convertMcpToolCall(item: McpToolCallItem): RuntimeMessage[] {
  const tuId = stableToolUseId(item.id, `${item.server}_${item.tool}`)
  const toolName = `mcp__${item.server}__${item.tool}`

  let resultContent = ''
  const isError = item.status === 'failed' || !!item.error

  if (item.error?.message) {
    resultContent = item.error.message
  } else if (item.result?.content) {
    resultContent = item.result.content
      .map((block) => (block.text ? block.text : JSON.stringify(block)))
      .join('\n')
  }

  return [
    {
      type: 'tool_use',
      id: tuId,
      name: toolName,
      input: item.arguments,
    },
    {
      type: 'tool_result',
      tool_use_id: tuId,
      content: resultContent,
      is_error: isError,
    },
  ]
}

// ─── 主入口 ───────────────────────────────────────────────────────────

/**
 * 将单个 app-server ThreadItem 转换为 RuntimeMessage[]。
 *
 * 用于两个场景：
 * 1. 实时对话：item/completed 通知中的 item → RuntimeMessage
 * 2. 历史查询：thread/read 返回的 ThreadItem → RuntimeMessage
 *
 * @param item — app-server ThreadItem（camelCase）
 * @param model — 模型名（用于 init 消息），默认 'codex'
 */
export function convertThreadItem(item: AppServerThreadItem): RuntimeMessage[] {
  switch (item.type) {
    case 'userMessage':
      // 用户消息：历史查询（thread/read）必走；实时对话 item/completed 也可能回显
      return [{ type: 'user_text', content: extractUserText(item.content) }]

    case 'agentMessage':
      // codex emits empty agentMessage before tool calls — skip to avoid empty UI cards
      if (!item.text?.trim()) return []
      return [{ type: 'text', content: item.text }]

    case 'reasoning': {
      const reasoningText = item.content.join('\n') || item.summary.join('\n')
      // codex emits reasoning items with empty content/summary arrays for
      // deepseek-v4-pro — skip to avoid empty text blocks in the UI
      if (!reasoningText.trim()) return []
      return [{ type: 'thinking', content: reasoningText }]
    }

    case 'commandExecution':
      return convertCommandExecution(item)

    case 'fileChange':
      return convertFileChange(item)

    case 'mcpToolCall':
      return convertMcpToolCall(item)

    case 'webSearch':
      return [
        {
          type: 'system',
          subtype: 'web_search',
          data: {
            query: item.query,
            action: item.action,
          },
        },
      ]

    case 'plan':
      return [
        {
          type: 'system',
          subtype: 'plan',
          data: { text: item.text },
        },
      ]

    case 'contextCompaction':
      // 协议只带 type+id；完成事件每次压缩一条，item/started 不走本函数。
      return [{ type: 'system', subtype: 'context_compaction', data: {} }]

    default:
      // 跳过尚未支持的类型（hookPrompt, dynamicToolCall, collabAgentToolCall,
      // imageView, imageGeneration, enteredReviewMode, exitedReviewMode）
      return []
  }
}

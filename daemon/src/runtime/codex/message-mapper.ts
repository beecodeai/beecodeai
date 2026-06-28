/**
 * Codex ThreadEvent → RuntimeMessage 转换
 *
 * 将 Codex SDK 产出的 ThreadEvent（JSONL 事件流）转换为 daemon 内部
 * RuntimeMessage 格式，之后由 toSDKMessage() 统一转为 Claude SDKMessage。
 *
 * ClaudeRuntime 不使用此模块（SDK 直出 SDKMessage）。
 *
 * 基于 @openai/codex-sdk@0.142.3 真实类型定义。
 */

import crypto from 'node:crypto'

import type {
  CommandExecutionItem,
  FileChangeItem,
  McpToolCallItem,
  ThreadEvent,
  ThreadItem,
} from '@openai/codex-sdk'
import type { RuntimeMessage } from '../types'

/** 生成 tool_use id（用 uuid，避免模块级全局可变状态） */
function nextToolUseId(): string {
  return `codex_tu_${crypto.randomUUID()}`
}

// ─── item 转换 ────────────────────────────────────────────────────────

function convertCommandExecution(item: CommandExecutionItem): RuntimeMessage[] {
  const tuId = nextToolUseId()
  const isError = item.status === 'failed' || (item.exit_code !== undefined && item.exit_code !== 0)

  const toolUse: RuntimeMessage = {
    type: 'tool_use',
    id: tuId,
    name: 'Bash',
    input: { command: item.command },
  }

  const toolResult: RuntimeMessage = {
    type: 'tool_result',
    tool_use_id: tuId,
    content: item.aggregated_output,
    is_error: isError,
  }

  return [toolUse, toolResult]
}

function convertFileChange(item: FileChangeItem): RuntimeMessage[] {
  return [
    {
      type: 'system',
      subtype: 'file_change',
      data: {
        changes: item.changes,
        status: item.status,
      },
    },
  ]
}

function convertMcpToolCall(item: McpToolCallItem): RuntimeMessage[] {
  const tuId = nextToolUseId()
  // 命名约定: mcp__<server>__<tool>
  const toolName = `mcp__${item.server}__${item.tool}`

  const toolUse: RuntimeMessage = {
    type: 'tool_use',
    id: tuId,
    name: toolName,
    input: item.arguments,
  }

  let resultContent = ''
  const isError = item.status === 'failed' || !!item.error

  if (item.error?.message) {
    resultContent = item.error.message
  } else if (item.result?.content) {
    resultContent = item.result.content
      .map((block) => ('text' in block ? block.text : JSON.stringify(block)))
      .join('\n')
  } else if (item.result?.structured_content) {
    resultContent = JSON.stringify(item.result.structured_content)
  }

  const toolResult: RuntimeMessage = {
    type: 'tool_result',
    tool_use_id: tuId,
    content: resultContent,
    is_error: isError,
  }

  return [toolUse, toolResult]
}

// ─── 主入口 ───────────────────────────────────────────────────────────

/**
 * 将单个 Codex ThreadEvent 转换为 RuntimeMessage[]。
 *
 * - thread.started → init
 * - turn.completed → result (success)
 * - turn.failed → result (error)
 * - item.completed → 按 item.type 分派
 * - error event → terminated
 * - turn.started / item.started / item.updated → 空（暂不支持增量）
 *
 * @param event — Codex ThreadEvent
 * @param model — 模型名（用于 init 消息），默认 'codex'
 */
export function convertThreadEvent(event: ThreadEvent, model = 'codex'): RuntimeMessage[] {
  switch (event.type) {
    // ── thread ──────────────────────────────────────────────────
    case 'thread.started':
      return [
        {
          type: 'init',
          session_id: event.thread_id,
          model,
        },
      ]

    // ── turn 终态 ───────────────────────────────────────────────
    case 'turn.completed':
      return [
        {
          type: 'result',
          status: 'success',
          text: 'Turn completed',
          usage: {
            input_tokens: event.usage.input_tokens,
            cached_input_tokens: event.usage.cached_input_tokens,
            output_tokens: event.usage.output_tokens,
            reasoning_output_tokens: event.usage.reasoning_output_tokens,
          },
        },
      ]

    case 'turn.failed':
      return [
        {
          type: 'result',
          status: 'error',
          text: event.error.message,
        },
      ]

    // ── item ────────────────────────────────────────────────────
    case 'item.completed':
      return convertCompletedItem(event.item)

    // ── 不支持增量 ──────────────────────────────────────────────
    case 'turn.started':
    case 'item.started':
    case 'item.updated':
      return []

    // ── stream error ────────────────────────────────────────────
    case 'error':
      return [
        {
          type: 'terminated',
          reason: event.message,
        },
      ]

    default:
      return []
  }
}

/** 按 item.type 分派到具体转换函数 */
function convertCompletedItem(item: ThreadItem): RuntimeMessage[] {
  switch (item.type) {
    case 'agent_message':
      return [{ type: 'text', content: item.text }]

    case 'reasoning':
      return [{ type: 'thinking', content: item.text }]

    case 'command_execution':
      return convertCommandExecution(item)

    case 'file_change':
      return convertFileChange(item)

    case 'mcp_tool_call':
      return convertMcpToolCall(item)

    case 'todo_list':
      return [
        {
          type: 'system',
          subtype: 'todo_list',
          data: { items: item.items },
        },
      ]

    case 'web_search':
      return [
        {
          type: 'system',
          subtype: 'web_search',
          data: { query: item.query },
        },
      ]

    case 'error':
      return [
        {
          type: 'terminated',
          reason: item.message,
        },
      ]

    default:
      return []
  }
}

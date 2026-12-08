/**
 * Pi Event → RuntimeMessage 转换器
 *
 * 将 Pi AgentSessionEvent 转换为 daemon 内部的 RuntimeMessage 类型，
 * 再通过 toSDKMessage() 转为前端可消费的 SDKMessage。
 *
 * 事件结构基于 @earendil-works/pi-coding-agent 0.84.2 类型与实测验证。
 *
 * 关键事件映射：
 * - agent_start        → raw only
 * - agent_end          → 无消息（单次 agent 循环结束，可能 auto-retry / follow-up）
 * - agent_settled      → raw only（业务 turn 的 result 由 PiRuntimeSession 在 active→settled 时生成）
 * - turn_start         → 无消息
 * - turn_end           → raw only（PiRuntimeSession 只保存最后一次摘要）
 * - message_update     → raw only（增量 delta 不投影 normalized）
 * - message_end        → assistant thinking / text
 * - tool_execution_start  → tool_use
 * - tool_execution_end    → tool_result
 * - 带 parentToolCallId 的嵌套事件（codemode 脚本内部调用）不投影：
 *   脚本输出已经汇总了结果，再投影会和脚本卡片重复。
 */

import type { RuntimeMessage } from '../types'

// ─── Pi 内部事件类型（最小化，基于 0.84.2 RPC 实测 + SDK 类型） ───

interface PiAgentStartEvent {
  type: 'agent_start'
}

interface PiAgentSettledEvent {
  type: 'agent_settled'
}

export interface PiTurnEndEvent {
  type: 'turn_end'
  message?: { stopReason?: string; errorMessage?: string; usage?: unknown }
  toolResults?: Array<{ content?: unknown }>
}

/** Pi message content block（基于 pi-ai TextContent / ThinkingContent / ToolCall） */
interface PiContentBlock {
  type: string
  text?: string
  thinking?: string
  thinkingSignature?: string
  // ToolCall 字段：message_end.content 可能携带，投影时跳过
  // （tool_use 由 tool_execution_start 投影，避免重复）
  id?: string
  name?: string
  arguments?: unknown
}

interface PiMessageEndEvent {
  type: 'message_end'
  message?: { role?: string; content?: PiContentBlock[] }
}

interface PiMessageUpdateEvent {
  type: 'message_update'
  message?: { content?: PiContentBlock[] }
  assistantMessageEvent?: {
    type: string
    contentIndex?: number
    delta?: string
    content?: string
  }
}

interface PiToolExecStartEvent {
  type: 'tool_execution_start'
  toolCallId: string
  toolName: string
  args: unknown
  /** 脚本内部（codemode）发起的嵌套调用：不单独投影为会话消息。 */
  parentToolCallId?: string
}

interface PiToolExecEndEvent {
  type: 'tool_execution_end'
  toolCallId: string
  toolName: string
  result: unknown
  isError: boolean
  parentToolCallId?: string
}

interface PiToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
  details?: unknown
}

/** Pi AgentSessionEvent 精简类型 */
export type PiEvent =
  | PiAgentStartEvent
  | PiAgentSettledEvent
  | { type: 'agent_end' }
  | { type: 'turn_start' }
  | PiTurnEndEvent
  | { type: 'message_start'; message?: unknown }
  | PiMessageUpdateEvent
  | PiMessageEndEvent
  | PiToolExecStartEvent
  | PiToolExecEndEvent
  | {
      type: 'tool_execution_update'
      toolCallId: string
      toolName: string
      args: unknown
      partialResult: unknown
    }
  | { type: 'compaction_start'; reason: string }
  | {
      type: 'compaction_end'
      reason: string
      result?: unknown
      aborted: boolean
      willRetry: boolean
    }
  | {
      type: 'auto_retry_start'
      attempt: number
      maxAttempts: number
      delayMs: number
      errorMessage: string
    }
  | { type: 'auto_retry_end'; success: boolean; attempt: number; finalError?: string }
  | { type: 'model_select'; model?: { provider?: string; id?: string } }
  | { type: string; [key: string]: unknown }

// ─── 转换逻辑 ──────────────────────────────────────────────────────

/**
 * 将单个 Pi 事件转换为 0..N 条 RuntimeMessage。
 *
 * @param event Pi AgentSessionEvent
 */
export function piEventToRuntimeMessages(event: PiEvent): RuntimeMessage[] {
  switch (event.type) {
    case 'message_update': {
      // delta 不投影 normalized：前端只需完整消息（由 message_end 投影）。
      // message_update 的 raw 仍忠实记录（累计快照在 PiRuntimeSession 压缩为观测值）。
      return []
    }

    case 'message_end': {
      const custom = convertCustomMessageEnd(event as PiMessageEndEvent)
      if (custom) return custom
      return convertMessageEnd(event as PiMessageEndEvent)
    }

    case 'tool_execution_start': {
      const tsEvent = event as PiToolExecStartEvent
      if (tsEvent.parentToolCallId) return []
      return [
        {
          type: 'tool_use',
          id: tsEvent.toolCallId,
          name: tsEvent.toolName,
          input: tsEvent.args,
        },
      ]
    }

    case 'tool_execution_end': {
      const teEvent = event as PiToolExecEndEvent
      if (teEvent.parentToolCallId) return []
      const content = formatToolResult(teEvent.result)
      // 转后台的 bash 带 details.bashStatus='running'：投影成结构化状态给前端，
      // 前端不解析正文判断"还在跑"。
      const bashStatus = (teEvent.result as { details?: { bashStatus?: unknown } }).details
        ?.bashStatus
      return [
        {
          type: 'tool_result',
          tool_use_id: teEvent.toolCallId,
          content,
          is_error: teEvent.isError,
          ...(bashStatus === 'running' ? { tool_status: 'running' as const } : {}),
        },
      ]
    }

    // 压缩完成：成功才产统一标记；失败 result 为 undefined 或带 errorMessage，取消时 aborted。
    // willRetry 在成功路径也可能为 true，不能当失败判据。
    case 'compaction_end': {
      const e = event as { aborted?: boolean; result?: unknown; errorMessage?: string }
      if (e.aborted || e.result === undefined || e.errorMessage !== undefined) return []
      return [{ type: 'system', subtype: 'context_compaction', data: {} }]
    }

    // 以下事件不产生对外消息
    // agent_end = 单次 agent 循环结束，之后可能 auto-retry / follow-up / 新的 agent_start
    case 'agent_end':
    case 'agent_start':
    case 'agent_settled':
    case 'turn_start':
    case 'turn_end':
    case 'message_start':
    case 'tool_execution_update':
    case 'compaction_start':
    case 'auto_retry_start':
    case 'auto_retry_end':
    case 'model_select':
      return []

    default:
      return []
  }
}

// ─── helpers ──────────────────────────────────────────────────────

/**
 * message_end → 完整消息（对齐 claude 完整消息范式）。
 *
 * Pi 的 message_end 携带完整 AssistantMessage（content 含完整 TextContent/ThinkingContent）。
 * 投影完整的 text/thinking block，让前端展示完整消息而非逐 token delta 碎片。
 *
 * 空 thinking 跳过：模型只回思考签名、没有正文时，pi 仍会保留 thinking block；
 * 这里不投影，否则前端会出现一张没有内容的「思考过程」卡片。
 *
 * toolCall 跳过：实测 toolCall 与 tool_execution_start 一一对应，tool_use 已由
 * tool_execution_start 投影，这里再投影会重复。
 */
/**
 * pi 的 custom message（扩展 sendMessage）会走 message_end，role 是 'custom'，
 * 携带 customType 与 details。这里只投影我们自己的后台任务结束通知，
 * 其余 custom message 保持原来的"不投影"行为。
 */
function convertCustomMessageEnd(event: PiMessageEndEvent): RuntimeMessage[] | undefined {
  const message = (event as { message?: { role?: string; customType?: string; details?: unknown } })
    .message
  if (message?.role !== 'custom' || message.customType !== 'pi-bash-background') return undefined
  const details =
    message.details && typeof message.details === 'object'
      ? (message.details as Record<string, unknown>)
      : {}
  return [{ type: 'system', subtype: 'bash_background_finished', data: details }]
}

function convertMessageEnd(event: PiMessageEndEvent): RuntimeMessage[] {
  if (event.message?.role !== 'assistant') return []
  const blocks = event.message?.content
  if (!Array.isArray(blocks)) return []
  const result: RuntimeMessage[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      result.push({ type: 'text', content: block.text })
    } else if (
      block.type === 'thinking' &&
      typeof block.thinking === 'string' &&
      block.thinking.trim() !== ''
    ) {
      result.push({
        type: 'thinking',
        content: block.thinking,
        ...(block.thinkingSignature !== undefined ? { signature: block.thinkingSignature } : {}),
      })
    }
    // toolCall / 未知类型跳过
  }
  return result
}

function formatToolResult(
  result: unknown,
): Extract<RuntimeMessage, { type: 'tool_result' }>['content'] {
  if (result === null || typeof result !== 'object') {
    throw new Error('invalid Pi tool result content')
  }
  const content = (result as Partial<PiToolResult>).content
  if (!Array.isArray(content)) throw new Error('invalid Pi tool result content')
  const blocks = content.map((block) => {
    if (block?.type === 'text' && typeof block.text === 'string') {
      return { type: 'text' as const, text: block.text }
    }
    if (
      block?.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      return {
        type: 'image' as const,
        source: {
          type: 'base64' as const,
          data: block.data,
          mediaType: block.mimeType,
        },
      }
    }
    throw new Error('invalid Pi tool result content')
  })
  if (blocks.every((block) => block.type === 'text')) {
    return blocks.map((block) => block.text).join('')
  }
  return blocks
}

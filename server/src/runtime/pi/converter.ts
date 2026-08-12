/**
 * Pi Event → RuntimeMessage 转换器
 *
 * 将 Pi AgentSessionEvent 转换为 daemon 内部的 RuntimeMessage 类型，
 * 再通过 toSDKMessage() 转为前端可消费的 SDKMessage。
 *
 * 事件结构基于 @earendil-works/pi-coding-agent 0.80.6 实测验证。
 *
 * 关键事件映射：
 * - agent_start        → init system（带 model 信息）
 * - agent_end          → 无消息（单次 agent 循环结束，可能 auto-retry / follow-up）
 * - agent_settled      → terminated（真正无事可做，session 结束）
 * - turn_start         → 无消息
 * - turn_end           → result
 * - message_update     → thinking / text（增量 delta）
 * - tool_execution_start  → tool_use
 * - tool_execution_end    → tool_result
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { type RuntimeMessage, toSDKMessage } from '../types'

// ─── Pi 内部事件类型（最小化，基于 0.80.6 RPC 实测 + SDK 类型） ───

interface PiAgentStartEvent {
  type: 'agent_start'
}

interface PiAgentSettledEvent {
  type: 'agent_settled'
}

interface PiTurnEndEvent {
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
  message?: { content?: PiContentBlock[] }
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
}

interface PiToolExecEndEvent {
  type: 'tool_execution_end'
  toolCallId: string
  toolName: string
  result: unknown
  isError: boolean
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

/** 模型信息（由 PiRuntimeSession 传入，避免全局可变状态导致并发串扰） */
export interface PiModelInfo {
  provider: string
  modelId: string
}

/**
 * 将单个 Pi 事件转换为 0..N 条 RuntimeMessage。
 *
 * @param event Pi AgentSessionEvent
 * @param modelInfo 可选，用于 init 消息的 model 字段
 */
export function piEventToRuntimeMessages(
  event: PiEvent,
  modelInfo?: PiModelInfo,
): RuntimeMessage[] {
  switch (event.type) {
    case 'agent_start': {
      // agent_start 携带 session 启动信息
      const model = modelInfo?.modelId ? `${modelInfo.provider}/${modelInfo.modelId}` : ''
      return [{ type: 'init', session_id: '', model }]
    }

    case 'agent_settled': {
      // agent_settled = 整个 session 无事可做（非单次循环结束），真正终止
      return [{ type: 'terminated', reason: 'agent_settled' }]
    }

    case 'turn_end': {
      const turnEvent = event as PiTurnEndEvent
      const msg = turnEvent.message
      const stopReason = msg?.stopReason
      const isError = stopReason === 'error' || stopReason === 'aborted'
      const text = isError ? (msg?.errorMessage ?? 'Unknown error') : (stopReason ?? 'completed')

      return [
        {
          type: 'result',
          status: isError ? 'error' : 'success',
          text,
          usage: msg?.usage,
        },
      ]
    }

    case 'message_update': {
      // delta 不投影 normalized：前端只需完整消息（由 message_end 投影）。
      // message_update 的 raw 仍忠实记录（累计快照在 PiRuntimeSession 压缩为观测值）。
      return []
    }

    case 'message_end': {
      return convertMessageEnd(event as PiMessageEndEvent)
    }

    case 'tool_execution_start': {
      const tsEvent = event as PiToolExecStartEvent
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
      const content = formatToolResult(teEvent.result)
      return [
        {
          type: 'tool_result',
          tool_use_id: teEvent.toolCallId,
          content,
          is_error: teEvent.isError,
        },
      ]
    }

    // 以下事件不产生对外消息
    // agent_end = 单次 agent 循环结束，之后可能 auto-retry / follow-up / 新的 agent_start
    case 'agent_end':
    case 'turn_start':
    case 'message_start':
    case 'tool_execution_update':
    case 'compaction_start':
    case 'compaction_end':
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
 * toolCall 跳过：实测 toolCall 与 tool_execution_start 一一对应，tool_use 已由
 * tool_execution_start 投影，这里再投影会重复。
 */
function convertMessageEnd(event: PiMessageEndEvent): RuntimeMessage[] {
  const blocks = event.message?.content
  if (!Array.isArray(blocks)) return []
  const result: RuntimeMessage[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      result.push({ type: 'text', content: block.text })
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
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

function formatToolResult(result: unknown): string {
  if (result === null || result === undefined) return ''
  if (typeof result === 'string') return result
  if (typeof result === 'object') {
    try {
      return JSON.stringify(result, null, 2)
    } catch {
      return String(result)
    }
  }
  return String(result)
}

// ─── 批量转换 ──────────────────────────────────────────────────────

export function convertPiEvent(event: PiEvent): Array<{ raw: unknown; normalized: SDKMessage[] }> {
  const messages = piEventToRuntimeMessages(event)
  if (messages.length === 0) return []

  return [
    {
      raw: event,
      normalized: messages.map((m) => toSDKMessage(m)),
    },
  ]
}

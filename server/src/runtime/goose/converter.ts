/**
 * ACP SessionUpdate → RuntimeMessage 转换
 *
 * 将 Goose ACP 的 session/update 通知事件映射为 RuntimeMessage，
 * 经 toSDKMessage() 统一转换为 SDKMessage。
 *
 * session/update 事件类型（7 种）→ RuntimeMessage（8 种）:
 * - agent_message_chunk → text（缓冲区累积，非 text 事件时 flush）
 * - agent_thought_chunk → thinking（缓冲区累积）
 * - user_message_chunk → user_text（session/load 历史回放）
 * - tool_call → tool_use
 * - tool_call_update → tool_result
 * - plan → system(subtype:plan)
 * - 其他（usage/commands/mode/config）→ 忽略
 *
 * Chunk 粒度处理：
 * Goose 逐 token 发 agent_message_chunk，每个 chunk 文本很短。
 * converter 只做逐条映射，聚合由 GooseRuntimeSession 的 flush 逻辑处理。
 */

import type { RuntimeMessage } from '../types'

/**
 * Goose session/update 事件的松散类型。
 */
export type GooseSessionUpdate = Record<string, unknown>

/**
 * 将单个 session/update 事件转换为 RuntimeMessage 数组。
 */
export function convertSessionUpdate(update: GooseSessionUpdate): RuntimeMessage[] {
  const type = update.sessionUpdate as string | undefined
  if (!type) return []

  switch (type) {
    case 'agent_message_chunk':
      return convertAgentMessageChunk(update)
    case 'agent_thought_chunk':
      return convertAgentThoughtChunk(update)
    case 'user_message_chunk':
      return convertUserMessageChunk(update)
    case 'tool_call':
      return convertToolCall(update)
    case 'tool_call_update':
      return convertToolCallUpdate(update)
    case 'plan':
      return convertPlan(update)
    default:
      return []
  }
}

// ─── private converters ─────────────────────────────────────────────────

function convertAgentMessageChunk(u: Record<string, unknown>): RuntimeMessage[] {
  const content = u.content as Record<string, unknown> | undefined
  if (content?.type !== 'text') return []
  const text = content.text as string
  if (!text) return []
  // 每个 chunk 单独产出，聚合由 session 层负责
  return [{ type: 'text', content: text }]
}

function convertAgentThoughtChunk(u: Record<string, unknown>): RuntimeMessage[] {
  const content = u.content as Record<string, unknown> | undefined
  if (content?.type !== 'text') return []
  const text = content.text as string
  if (!text) return []
  return [{ type: 'thinking', content: text }]
}

function convertUserMessageChunk(u: Record<string, unknown>): RuntimeMessage[] {
  const content = u.content as Record<string, unknown> | undefined
  if (content?.type !== 'text') return []
  const text = content.text as string
  if (!text) return []
  return [{ type: 'user_text', content: text }]
}

function convertToolCall(u: Record<string, unknown>): RuntimeMessage[] {
  const id = u.toolCallId as string
  const name = (u.title as string) || (u.kind as string) || 'unknown'
  if (!id) return []
  return [
    {
      type: 'tool_use',
      id,
      name,
      input: u.rawInput ?? {},
    },
  ]
}

function convertToolCallUpdate(u: Record<string, unknown>): RuntimeMessage[] {
  const status = u.status as string | undefined
  if (status !== 'completed' && status !== 'failed') return []

  const toolUseId = u.toolCallId as string
  if (!toolUseId) return []

  const rawOutput = u.rawOutput
  let content: string
  if (typeof rawOutput === 'string') {
    content = rawOutput
  } else if (rawOutput !== undefined && rawOutput !== null) {
    content = JSON.stringify(rawOutput)
  } else {
    content = extractTextFromToolContent(u.content as unknown)
  }

  return [
    {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content,
      is_error: status === 'failed',
    },
  ]
}

function convertPlan(u: Record<string, unknown>): RuntimeMessage[] {
  const plan = u.plan
  if (!plan) return []
  return [
    {
      type: 'system',
      subtype: 'plan',
      data: { plan },
    },
  ]
}

// ─── helpers ─────────────────────────────────────────────────────────────

function extractTextFromToolContent(content: unknown): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)

  for (const item of content) {
    if (item && typeof item === 'object') {
      const c = item as Record<string, unknown>
      if (c.type === 'text' && typeof c.text === 'string') {
        return c.text
      }
    }
  }
  return ''
}

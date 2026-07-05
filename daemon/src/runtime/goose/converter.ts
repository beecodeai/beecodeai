/**
 * ACP SessionUpdate → RuntimeMessage 转换
 *
 * 将 Goose ACP 的 session/update 通知事件映射为 RuntimeMessage，
 * 经 toSDKMessage() 统一转换为 SDKMessage。
 *
 * session/update 事件类型（7 种）→ RuntimeMessage（8 种）:
 * - agent_message_chunk → text
 * - agent_thought_chunk → thinking
 * - user_message_chunk → user_text（session/load 历史回放）
 * - tool_call → tool_use
 * - tool_call_update → tool_result
 * - plan → system(subtype:plan)
 * - 其他（usage/commands/mode/config）→ 忽略
 */

import type { RuntimeMessage } from '../types'

/**
 * Goose session/update 事件的松散类型。
 * 使用 Record 而非 SDK 的精确 Schema 联合类型，
 * 因为 SDK 的 SessionUpdate 是 Zod union，在 TS 中难以精确匹配。
 * 运行时通过 sessionUpdate 字段判断，容错处理。
 */
export type GooseSessionUpdate = Record<string, unknown>

/**
 * 将单个 session/update 事件转换为 RuntimeMessage 数组。
 * 大多数事件产出 1 个消息，返回空数组表示该事件应忽略。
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
      // usage_update, available_commands_update, config_option_update,
      // current_mode_update, session_info_update → 不映射
      return []
  }
}

// ─── private converters ─────────────────────────────────────────────────

function convertAgentMessageChunk(u: Record<string, unknown>): RuntimeMessage[] {
  const content = u.content as Record<string, unknown> | undefined
  if (content?.type !== 'text') return []
  const text = content.text as string
  if (!text) return []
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
  // 只取终态（completed / failed）
  if (status !== 'completed' && status !== 'failed') return []

  const toolUseId = u.toolCallId as string
  if (!toolUseId) return []

  // rawOutput 优先；content 是 ToolCallContent[]，提取文本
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

/**
 * 从 ToolCallContent 数组中提取纯文本内容。
 */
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

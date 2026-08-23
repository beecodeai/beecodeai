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
  if (!id) return []
  const identity = extractToolIdentity(u)
  const { name, input } = canonicalizeTool(identity, u.rawInput)
  return [
    {
      type: 'tool_use',
      id,
      name,
      input,
    },
  ]
}

function convertToolCallUpdate(u: Record<string, unknown>): RuntimeMessage[] {
  const status = u.status as string | undefined
  if (status !== 'completed' && status !== 'failed') return []

  const toolUseId = u.toolCallId as string
  if (!toolUseId) return []

  const toolContent = u.content
  const rawOutput = u.rawOutput
  let content: string
  if (hasToolContent(toolContent)) {
    content = extractTextFromToolContent(toolContent)
  } else if (typeof rawOutput === 'string') {
    content = rawOutput
  } else if (rawOutput !== undefined && rawOutput !== null) {
    content = JSON.stringify(rawOutput)
  } else {
    content = extractTextFromToolContent(toolContent)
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

function hasToolContent(content: unknown): boolean {
  if (Array.isArray(content)) return content.length > 0
  return content !== undefined && content !== null && content !== ''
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
  if (!Array.isArray(content)) return unsupportedToolContent(content)
  if (content.length === 0) return ''

  const blocks: string[] = []
  for (const item of content) {
    if (item && typeof item === 'object') {
      const c = item as Record<string, unknown>
      if (c.type === 'text' && typeof c.text === 'string') {
        blocks.push(c.text)
        continue
      }
      if (c.type === 'content' && c.content && typeof c.content === 'object') {
        const nested = c.content as Record<string, unknown>
        if (nested.type === 'text' && typeof nested.text === 'string') {
          blocks.push(nested.text)
          continue
        }
      }
    }
    blocks.push(unsupportedToolContent(item))
  }
  return blocks.join('\n')
}

function unsupportedToolContent(content: unknown): string {
  return `Unsupported ACP tool content variant: ${JSON.stringify(content)}`
}

interface ToolIdentity {
  extensionName?: string
  toolName: string
}

function extractToolIdentity(u: Record<string, unknown>): ToolIdentity {
  const meta = u._meta as Record<string, unknown> | undefined
  const goose = meta?.goose as Record<string, unknown> | undefined
  const toolCall = goose?.toolCall as Record<string, unknown> | undefined
  const toolName = typeof toolCall?.toolName === 'string' ? toolCall.toolName : undefined
  const extensionName =
    typeof toolCall?.extensionName === 'string' ? toolCall.extensionName : undefined

  if (toolName) return { extensionName, toolName }
  if (typeof u.name === 'string' && u.name) return { toolName: u.name }
  if (typeof u.kind === 'string' && u.kind) return { toolName: u.kind }
  if (typeof u.title === 'string' && u.title) return { toolName: u.title }
  return { toolName: 'unknown' }
}

function canonicalizeTool(
  identity: ToolIdentity,
  rawInput: unknown,
): { name: string; input: unknown } {
  const stableName = identity.extensionName
    ? `${identity.extensionName}/${identity.toolName}`
    : identity.toolName
  if (identity.extensionName !== 'developer') {
    return { name: stableName, input: rawInput ?? {} }
  }

  const input = isRecord(rawInput) ? { ...rawInput } : {}
  switch (identity.toolName) {
    case 'shell':
      return { name: 'Bash', input }
    case 'read':
      renameInputField(input, 'path', 'file_path')
      return { name: 'Read', input }
    case 'write':
      renameInputField(input, 'path', 'file_path')
      return { name: 'Write', input }
    case 'edit':
      renameInputField(input, 'path', 'file_path')
      renameInputField(input, 'before', 'old_string')
      renameInputField(input, 'after', 'new_string')
      return { name: 'Edit', input }
    default:
      return { name: stableName, input: rawInput ?? {} }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function renameInputField(
  input: Record<string, unknown>,
  source: string,
  destination: string,
): void {
  if (source in input) {
    input[destination] = input[source]
    delete input[source]
  }
}

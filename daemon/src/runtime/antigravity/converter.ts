import type { RuntimeMessage } from '../types'

/** Antigravity ACP session/update 的松散形状（协议会扩展，未知字段保留在 raw）。 */
export type AntigravitySessionUpdate = Record<string, unknown> & {
  sessionUpdate?: string
}

export function convertSessionUpdate(update: AntigravitySessionUpdate): RuntimeMessage[] {
  const type = update.sessionUpdate
  switch (type) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const content = update.content
      if (!isRecord(content) || content.type !== 'text' || typeof content.text !== 'string')
        return []
      return [
        {
          type: type === 'agent_thought_chunk' ? 'thinking' : 'text',
          content: content.text,
        },
      ]
    }
    case 'user_message_chunk': {
      const content = update.content
      if (!isRecord(content) || content.type !== 'text' || typeof content.text !== 'string')
        return []
      return [{ type: 'user_text', content: content.text }]
    }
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

function convertToolCall(u: AntigravitySessionUpdate): RuntimeMessage[] {
  const id = toolCallId(u)
  if (!id) return []
  const rawInput = u.rawInput ?? u.args
  const canonical = canonicalizeTool(extractToolName(u), rawInput)
  return [{ type: 'tool_use', id, name: canonical.name, input: canonical.input }]
}

function convertToolCallUpdate(u: AntigravitySessionUpdate): RuntimeMessage[] {
  const status = typeof u.status === 'string' ? u.status : undefined
  if (status !== 'completed' && status !== 'failed') return []
  const toolUseId = toolCallId(u)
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

function convertPlan(u: AntigravitySessionUpdate): RuntimeMessage[] {
  const plan = u.plan
  if (!plan) return []
  return [{ type: 'system', subtype: 'plan', data: { plan } }]
}

function toolCallId(u: AntigravitySessionUpdate): string | undefined {
  return typeof u.toolCallId === 'string' && u.toolCallId ? u.toolCallId : undefined
}

function extractToolName(u: AntigravitySessionUpdate): string {
  if (typeof u.name === 'string' && u.name) return u.name
  if (typeof u.kind === 'string' && u.kind) return u.kind
  if (typeof u.title === 'string' && u.title) return u.title
  return 'unknown'
}

/** 映射到 Web 已有的 canonical 工具名（参数同时补上 canonical 读取的字段，原字段保留）。 */
function canonicalizeTool(toolName: string, rawInput: unknown): { name: string; input: unknown } {
  if (!isRecord(rawInput)) return { name: toolName, input: rawInput ?? {} }
  const input: Record<string, unknown> = { ...rawInput }
  switch (toolName) {
    case 'run_command':
      setField(input, 'command', firstString(input.CommandLine, input.command))
      return { name: 'Bash', input }
    case 'write_file':
    case 'write_to_file':
      setField(
        input,
        'file_path',
        firstString(input.TargetFile, input.AbsolutePath, input.Path, input.file_path),
      )
      setField(input, 'content', firstString(input.CodeContent, input.Content, input.content))
      return { name: 'Write', input }
    case 'view_file':
    case 'read_file':
    case 'get_file':
      setField(
        input,
        'file_path',
        firstString(input.AbsolutePath, input.TargetFile, input.Path, input.file_path),
      )
      return { name: 'Read', input }
    case 'edit_file':
      setField(
        input,
        'file_path',
        firstString(input.TargetFile, input.AbsolutePath, input.Path, input.file_path),
      )
      return { name: 'Edit', input }
    default:
      return { name: toolName, input }
  }
}

function setField(input: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value !== undefined) input[key] = value
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function hasToolContent(content: unknown): boolean {
  if (Array.isArray(content)) return content.length > 0
  return content !== undefined && content !== null && content !== ''
}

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
  return typeof content === 'string' ? content : JSON.stringify(content)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

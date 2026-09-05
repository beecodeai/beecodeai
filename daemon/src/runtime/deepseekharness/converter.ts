import type { RuntimeMessage } from '../types'
import type { DeepSeekHarnessSessionUpdate } from './client-connection'

export function convertDeepSeekHarnessToolUse(
  update: DeepSeekHarnessSessionUpdate,
  stableName = 'unknown',
): RuntimeMessage | undefined {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
  if (!id) return undefined
  return {
    type: 'tool_use',
    id,
    name: stableName,
    input: isRecord(update.rawInput) ? update.rawInput : {},
  }
}

export function convertDeepSeekHarnessToolResult(
  update: DeepSeekHarnessSessionUpdate,
): RuntimeMessage | undefined {
  const status = typeof update.status === 'string' ? update.status : undefined
  if (status !== 'completed' && status !== 'failed') return undefined
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
  if (!id) return undefined
  return {
    type: 'tool_result',
    tool_use_id: id,
    content: convertToolOutput(update.rawOutput ?? update.content),
    is_error: status === 'failed',
  }
}

export function deepSeekHarnessToolName(update: DeepSeekHarnessSessionUpdate): string | undefined {
  if (typeof update.title === 'string' && update.title) return update.title
  if (typeof update.kind === 'string' && update.kind) return update.kind
  return undefined
}

function convertToolOutput(output: unknown): string {
  if (typeof output === 'string') return output
  if (output == null) return ''
  if (!Array.isArray(output)) return JSON.stringify(output)
  return output
    .map((item) => {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') return item.text
      return JSON.stringify(item)
    })
    .join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

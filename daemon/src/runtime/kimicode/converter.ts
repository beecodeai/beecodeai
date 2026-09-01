import type { RuntimeMessage } from '../types'
import type { KimiSessionUpdate } from './client-connection'

export function convertKimiToolUse(
  update: KimiSessionUpdate,
  fallbackName = 'unknown',
): RuntimeMessage | undefined {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
  if (!id) return undefined
  const name = canonicalToolName(toolName(update) ?? fallbackName)
  return {
    type: 'tool_use',
    id,
    name,
    input: canonicalToolInput(name, update.rawInput),
  }
}

export function convertKimiToolResult(update: KimiSessionUpdate): RuntimeMessage | undefined {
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

export function convertKimiPlan(update: KimiSessionUpdate): RuntimeMessage | undefined {
  if (update.sessionUpdate !== 'plan' || update.plan === undefined) return undefined
  return { type: 'system', subtype: 'plan', data: { plan: update.plan } }
}

export function toolName(update: KimiSessionUpdate): string | undefined {
  if (typeof update.title === 'string' && update.title) return update.title
  if (typeof update.kind === 'string' && update.kind) return update.kind
  return undefined
}

function canonicalToolName(name: string): string {
  if (name === 'ReadMediaFile') return 'Read'
  return name
}

function canonicalToolInput(name: string, rawInput: unknown): unknown {
  if (!isRecord(rawInput)) return {}
  const input = { ...rawInput }
  if (['Read', 'Write', 'Edit'].includes(name) && 'path' in input) {
    input.file_path = input.path
    delete input.path
  }
  return input
}

type ToolResultContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; source: { type: 'base64'; data: string; mediaType: string } }
    >

function convertToolOutput(output: unknown): ToolResultContent {
  if (!Array.isArray(output)) {
    if (typeof output === 'string') return output
    return output == null ? '' : JSON.stringify(output)
  }
  const blocks: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; source: { type: 'base64'; data: string; mediaType: string } }
  > = []
  for (const item of output) {
    if (!isRecord(item)) {
      blocks.push({ type: 'text', text: JSON.stringify(item) })
      continue
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      blocks.push({ type: 'text', text: item.text })
      continue
    }
    if (item.type === 'image_url' && isRecord(item.imageUrl)) {
      const parsed = parseImageDataUrl(item.imageUrl.url)
      if (parsed) {
        blocks.push({ type: 'image', source: parsed })
        continue
      }
    }
    blocks.push({ type: 'text', text: `Unsupported Kimi tool output: ${JSON.stringify(item)}` })
  }
  return blocks
}

function parseImageDataUrl(
  value: unknown,
): { type: 'base64'; data: string; mediaType: string } | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(value)
  if (!match) return undefined
  return { type: 'base64', mediaType: match[1], data: match[2].replace(/[\r\n]/g, '') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

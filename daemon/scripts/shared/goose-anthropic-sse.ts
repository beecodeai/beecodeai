import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export function buildSSEEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export async function readJsonBody(
  request: IncomingMessage,
): Promise<Record<string, unknown> | null> {
  let raw = ''
  for await (const chunk of request) raw += chunk
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

export function isAuxiliaryRequest(body: Record<string, unknown> | null): boolean {
  const system = body?.system
  return (
    typeof system === 'string' &&
    (system.includes('Generate a short title') || system.includes('Summarize this tool call'))
  )
}

export function hasToolResult(body: Record<string, unknown> | null): boolean {
  const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block: Record<string, unknown>) => block.type === 'tool_result'),
  )
}

export function writeTextResponse(response: ServerResponse, text: string, outputTokens = 5): void {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  response.write(
    buildSSEEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        content: [],
      },
    }),
  )
  response.write(
    buildSSEEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
  )
  response.write(
    buildSSEEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
  )
  response.write(buildSSEEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  response.write(
    buildSSEEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: outputTokens },
    }),
  )
  response.write(buildSSEEvent('message_stop', { type: 'message_stop' }))
  response.end()
}

export function writeToolUseResponse(
  response: ServerResponse,
  toolUseId: string,
  name: string,
  input: Record<string, unknown>,
): void {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  response.write(
    buildSSEEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        content: [],
      },
    }),
  )
  response.write(
    buildSSEEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: toolUseId, name, input: {} },
    }),
  )
  response.write(
    buildSSEEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    }),
  )
  response.write(buildSSEEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  response.write(
    buildSSEEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 50 },
    }),
  )
  response.write(buildSSEEvent('message_stop', { type: 'message_stop' }))
  response.end()
}

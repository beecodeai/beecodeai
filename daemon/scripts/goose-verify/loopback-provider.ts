import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  readJsonBody,
  writeTextResponse,
  writeToolUseResponse,
} from '../shared/goose-anthropic-sse'
import { closeServer, waitFor } from '../shared/goose-verifier-process'

export type RequestPurpose = 'models' | 'title' | 'tool_summary' | 'conversation'

export interface RecordedRequest {
  purpose: RequestPurpose
  body: Record<string, unknown> | null
  events: string[]
}

interface ToolInvocation {
  name: string
  input: Record<string, unknown>
}

interface LoopbackProviderOptions {
  uniqueOutput: string
  buildToolInvocation(): ToolInvocation
}

export interface LoopbackProvider {
  server: Server
  port: number
  recordedRequests: RecordedRequest[]
  getVerifiedToolResult(): string
  getCounts(): {
    conversation: number
    title: number
    toolSummary: number
    models: number
  }
  waitForFirstConversation(timeoutMs: number): Promise<RecordedRequest>
  close(): Promise<void>
}

function classifyRequest(body: Record<string, unknown> | null): RequestPurpose {
  if (!body) return 'models'
  const system = body.system
  if (typeof system === 'string') {
    if (system.includes('Generate a short title')) return 'title'
    if (system.includes('Summarize this tool call')) return 'tool_summary'
  }
  return 'conversation'
}

function containsToolResult(body: Record<string, unknown> | null): boolean {
  const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block: Record<string, unknown>) => block.type === 'tool_result'),
  )
}

export async function startLoopbackProvider(
  options: LoopbackProviderOptions,
): Promise<LoopbackProvider> {
  const recordedRequests: RecordedRequest[] = []
  let verifiedToolResult = ''
  let conversation = 0
  let title = 0
  let toolSummary = 0
  let models = 0
  let firstConversation: RecordedRequest | undefined

  const server = createServer(async (request, response) => {
    try {
      const url = request.url ?? ''
      const method = request.method ?? 'GET'
      const body = await readJsonBody(request)

      if (method === 'GET' && url.includes('/v1/models')) {
        models++
        recordedRequests.push({ purpose: 'models', body: null, events: [] })
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514', object: 'model' }] }),
        )
        return
      }

      if (method !== 'POST' || !url.includes('/v1/messages')) {
        response.writeHead(404)
        response.end()
        return
      }

      const purpose = classifyRequest(body)
      const recorded: RecordedRequest = { purpose, body, events: [] }
      recordedRequests.push(recorded)
      if (purpose === 'title' || purpose === 'tool_summary') {
        if (purpose === 'title') title++
        else toolSummary++
        writeTextResponse(
          response,
          purpose === 'title' ? 'Loopback Test Session' : 'Tool call summarized',
          10,
        )
        return
      }

      conversation++
      if (containsToolResult(body)) {
        const messages = (body?.messages ?? []) as Array<Record<string, unknown>>
        for (const message of messages) {
          if (!Array.isArray(message.content)) continue
          for (const block of message.content) {
            if (block.type !== 'tool_result') continue
            verifiedToolResult = JSON.stringify(block.content ?? '')
            recorded.events.push('tool_result_received')
            if (verifiedToolResult.includes(options.uniqueOutput)) {
              recorded.events.push('tool_result_verified')
            }
          }
        }
        recorded.events.push('end_turn')
        writeTextResponse(response, 'Loopback tool executed successfully.', 15)
        return
      }

      recorded.events.push('tool_use')
      const invocation = options.buildToolInvocation()
      const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
      writeToolUseResponse(response, toolUseId, invocation.name, invocation.input)
      firstConversation = recorded
    } catch (error) {
      console.error('Loopback provider error:', error)
      try {
        response.writeHead(500)
        response.end()
      } catch {
        // The client may already have closed the response.
      }
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    server,
    port: (server.address() as AddressInfo).port,
    recordedRequests,
    getVerifiedToolResult: () => verifiedToolResult,
    getCounts: () => ({ conversation, title, toolSummary, models }),
    async waitForFirstConversation(timeoutMs) {
      await waitFor(
        () => firstConversation !== undefined,
        timeoutMs,
        'first Goose conversation',
        100,
      )
      return firstConversation!
    },
    close: () => closeServer(server),
  }
}

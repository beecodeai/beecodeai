/**
 * Deterministic loopback Anthropic Messages provider for the Claude isolation verifier.
 *
 * The real Claude Worker points its `ANTHROPIC_BASE_URL` at one of these local
 * servers, so no model or external network is involved. Every request is answered
 * from the request body alone:
 *
 * - auxiliary requests (title / summary) expose an empty tool list -> plain text
 * - the last user message carrying a tool_result closes the turn -> plain text
 * - the sleep sentinel triggers the built-in Bash tool, everything else triggers
 *   the `session_probe` MCP tool
 *
 * The end-of-turn text embeds the provider label. The verifier asserts that each
 * Session's Message Store only ever contains its own label, which proves the two
 * concurrent Workers used their own provider config.
 */
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  readJsonBody,
  writeTextResponse,
  writeToolUseResponse,
} from '../shared/goose-anthropic-sse'
import { closeServer, waitFor } from '../shared/goose-verifier-process'

export const MCP_SERVER_NAME = 'beecode_verifier'
export const PROBE_TOOL_NAME = `mcp__${MCP_SERVER_NAME}__session_probe`
export const PROBE_SENTINEL = 'CLAUDE_VERIFY_PROBE_SENTINEL'
export const SLEEP_SENTINEL = 'CLAUDE_VERIFY_SLEEP_SENTINEL'
// Claude Code 2.1.346 起会把「standalone sleep」直接判为 blocked（提示改用 until 循环等
// 条件），所以这里用一个永不满足的条件循环：CLI 放行，进程一直活着，供 cgroup 断言。
export const SLEEP_MARKER = '/tmp/beecodeai-claude-verify-sleep-release'
export const SLEEP_COMMAND = `until [ -f ${SLEEP_MARKER} ]; do sleep 2; done`

export interface ClaudeLoopbackProvider {
  readonly label: string
  readonly port: number
  /** Number of `/v1/messages` requests served (auxiliary and conversation). */
  requestCount(): number
  waitForRequestCount(count: number, timeoutMs: number): Promise<void>
  close(): Promise<void>
}

type ProviderDecision =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input: Record<string, unknown> }

function lastUserMessage(body: Record<string, unknown>): Record<string, unknown> | null {
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Record<string, unknown>
    if (message?.role === 'user') return message
  }
  return null
}

function hasToolResultBlock(message: Record<string, unknown> | null): boolean {
  if (!message || !Array.isArray(message.content)) return false
  return message.content.some((block) => (block as Record<string, unknown>).type === 'tool_result')
}

function userText(message: Record<string, unknown> | null): string {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => (block as Record<string, unknown>).type === 'text')
    .map((block) => String((block as Record<string, unknown>).text ?? ''))
    .join(' ')
}

function decide(body: Record<string, unknown>, endTurnText: string): ProviderDecision {
  // Claude Code asks the model to generate a short title with an empty tool list;
  // answering those with a tool_use would waste a tool call.
  const tools = body.tools
  if (!Array.isArray(tools) || tools.length === 0) {
    return { kind: 'text', text: 'loopback-auxiliary' }
  }
  const lastUser = lastUserMessage(body)
  // Only the *last* user message decides whether a tool_result is pending; older
  // turns keep their tool_result blocks in the transcript and must be ignored.
  if (hasToolResultBlock(lastUser)) return { kind: 'text', text: endTurnText }
  const text = userText(lastUser)
  if (text.includes(SLEEP_SENTINEL)) {
    return { kind: 'tool', name: 'Bash', input: { command: SLEEP_COMMAND } }
  }
  return { kind: 'tool', name: PROBE_TOOL_NAME, input: {} }
}

export async function startClaudeLoopbackProvider(label: string): Promise<ClaudeLoopbackProvider> {
  const endTurnText = `PROVIDER-${label}`
  let requestCount = 0

  const server: Server = createServer(async (request, response) => {
    try {
      const url = request.url ?? ''
      const method = request.method ?? 'GET'

      if (method === 'GET' && url.includes('/v1/models')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514', object: 'model' }] }),
        )
        return
      }

      if (method === 'POST' && url.includes('count_tokens')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ input_tokens: 10 }))
        return
      }

      if (method !== 'POST' || !url.includes('/v1/messages')) {
        response.writeHead(404)
        response.end()
        return
      }

      const body = await readJsonBody(request)
      if (!body) {
        response.writeHead(400)
        response.end()
        return
      }
      requestCount += 1
      const decision = decide(body, endTurnText)
      if (decision.kind === 'tool') {
        const toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
        writeToolUseResponse(response, toolUseId, decision.name, decision.input)
      } else {
        writeTextResponse(response, decision.text, 5)
      }
    } catch (error) {
      console.error(`[claude-loopback ${label}] provider error:`, error)
      try {
        response.writeHead(500)
        response.end()
      } catch {
        // The client may already have closed the response.
      }
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    label,
    port,
    requestCount: () => requestCount,
    waitForRequestCount: (count, timeoutMs) =>
      waitFor(() => requestCount >= count, timeoutMs, `${label} provider requests`, 100),
    close: () => closeServer(server),
  }
}

import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  hasToolResult,
  isAuxiliaryRequest,
  readJsonBody,
  writeTextResponse,
  writeToolUseResponse,
} from '../shared/goose-anthropic-sse'
import { closeServer, waitFor } from '../shared/goose-verifier-process'

export interface ProviderRequest {
  body: Record<string, unknown> | null
  timestamp: number
}

interface SigkillProviderOptions {
  commandPidFile: string
  grandchildPidFile: string
  releaseFile: string
  markerFile: string
  uniqueOutput: string
}

export interface SigkillProvider {
  server: Server
  port: number
  requests: ProviderRequest[]
  getToolUseId(): string | undefined
  getToolUseResponseCount(): number
  waitForFirstConversation(timeoutMs: number): Promise<void>
  close(): Promise<void>
}

export async function startSigkillProvider(
  options: SigkillProviderOptions,
): Promise<SigkillProvider> {
  const requests: ProviderRequest[] = []
  let toolUseId: string | undefined
  let toolUseResponseCount = 0
  let firstConversationSeen = false

  const server = createServer(async (request, response) => {
    try {
      const requestStartedAt = Date.now()
      const url = request.url ?? ''
      const method = request.method ?? 'GET'
      const body = await readJsonBody(request)

      if (method === 'GET' && url.includes('/v1/models')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514' }] }))
        return
      }
      if (method !== 'POST' || !url.includes('/v1/messages')) {
        response.writeHead(404)
        response.end()
        return
      }
      if (isAuxiliaryRequest(body)) {
        writeTextResponse(response, 'Summary')
        return
      }

      requests.push({ body, timestamp: requestStartedAt })
      if (hasToolResult(body)) {
        writeTextResponse(response, 'Done.')
        return
      }

      const hasTools = Array.isArray(body?.tools) && body.tools.length > 0
      if (!hasTools || toolUseResponseCount > 0) {
        writeTextResponse(response, 'OK.')
        return
      }

      const shellCommand = [
        `echo $$ > ${options.commandPidFile}`,
        `(sleep 300 >/dev/null 2>&1 & echo $! > ${options.grandchildPidFile})`,
        `echo "${options.uniqueOutput}"`,
        `echo "${options.uniqueOutput}" > ${options.markerFile}`,
        `while [ ! -f ${options.releaseFile} ]; do sleep 0.1; done`,
      ].join('\n')
      toolUseId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
      toolUseResponseCount++
      writeToolUseResponse(response, toolUseId, 'shell', { command: shellCommand })
      firstConversationSeen = true
    } catch (error) {
      console.error('SIGKILL provider error:', error)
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
    requests,
    getToolUseId: () => toolUseId,
    getToolUseResponseCount: () => toolUseResponseCount,
    waitForFirstConversation: (timeoutMs) =>
      waitFor(() => firstConversationSeen, timeoutMs, 'first SIGKILL conversation', 100),
    close: () => closeServer(server),
  }
}

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  isAuxiliaryRequest,
  readJsonBody,
  writeTextResponse,
  writeToolUseResponse,
} from '../shared/goose-anthropic-sse'
import { closeServer } from '../shared/goose-verifier-process'

interface ResumeProviderOptions {
  uniqueOutput: string
}

export interface ResumeProvider {
  port: number
  conversationCount(): number
  resumeHistoryVerified(): boolean
  close(): Promise<void>
}

export async function startResumeProvider(options: ResumeProviderOptions): Promise<ResumeProvider> {
  let conversations = 0
  let resumeHistoryVerified = false
  const server = createServer(async (request, response) => {
    try {
      const url = request.url ?? ''
      if (request.method === 'GET' && url.includes('/v1/models')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-20250514', object: 'model' }] }),
        )
        return
      }
      const body = await readJsonBody(request)
      if (request.method !== 'POST' || !url.includes('/v1/messages')) {
        response.writeHead(404)
        response.end()
        return
      }
      if (isAuxiliaryRequest(body)) {
        writeTextResponse(response, 'Resume verification')
        return
      }

      conversations++
      const serialized = JSON.stringify(body)
      if (serialized.includes('Verify the resumed Goose session')) {
        resumeHistoryVerified =
          serialized.includes(options.uniqueOutput) && serialized.includes('tool_result')
        writeTextResponse(response, `resume-confirmed ${options.uniqueOutput}`)
        return
      }
      if (
        serialized.includes('Run the resume verification command.') &&
        !serialized.includes('tool_result')
      ) {
        writeToolUseResponse(
          response,
          `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          'shell',
          { command: `printf '%s\\n' '${options.uniqueOutput}'` },
        )
        return
      }
      if (serialized.includes('tool_result')) {
        writeTextResponse(response, `phase-one-complete ${options.uniqueOutput}`)
        return
      }
      writeTextResponse(response, 'Resume verifier provider ready.')
    } catch (error) {
      console.error('Resume provider error:', error)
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
    port: (server.address() as AddressInfo).port,
    conversationCount: () => conversations,
    resumeHistoryVerified: () => resumeHistoryVerified,
    close: () => closeServer(server),
  }
}

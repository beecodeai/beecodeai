import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { MAX_BODY_BYTES } from '../http-body'
import { emitRequestFact } from '../request-fact'
import type { SessionRegistry } from '../session/registry'

export const DAEMON_HTTP_IDLE_TIMEOUT_SECONDS = 255

export interface DaemonTransportConfig {
  host: string
  port: number
  app: Hono
  registry: SessionRegistry
}

export class DaemonTransport {
  private readonly config: DaemonTransportConfig
  private httpServer: Bun.Server<unknown> | null = null
  private startPromise: Promise<{ port: number }> | null = null
  private stopPromise: Promise<void> | null = null

  constructor(config: DaemonTransportConfig) {
    this.config = config
  }

  start(): Promise<{ port: number }> {
    if (!this.startPromise) {
      this.startPromise = Promise.resolve().then(() => {
        this.httpServer = Bun.serve({
          hostname: this.config.host,
          port: this.config.port,
          idleTimeout: DAEMON_HTTP_IDLE_TIMEOUT_SECONDS,
          fetch: (request) => this.handleRequest(request),
        })
        const port = this.httpServer.port
        if (port === undefined) throw new Error('daemon HTTP server did not expose a TCP port')
        console.log(`Daemon listening on http://${this.config.host}:${port}`)
        return { port }
      })
    }
    return this.startPromise
  }

  stop(): Promise<void> {
    if (!this.stopPromise) this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async handleRequest(request: Request): Promise<Response> {
    const requestId = request.headers.get('X-Request-Id')?.trim() || randomUUID()
    const method = request.method.toUpperCase()
    const path = new URL(request.url).pathname
    let response: Response
    try {
      const boundedRequest = await enforceBodyLimit(request, requestId)
      response =
        boundedRequest instanceof Response
          ? boundedRequest
          : await this.config.app.fetch(boundedRequest)
    } catch (error) {
      console.error(`[daemon-transport] rid=${requestId} internal error:`, error)
      response = jsonError(500, 'InternalError', '内部错误', requestId)
    }
    emitRequestFact({
      endpointRole: 'daemon',
      requestId,
      method,
      path,
      status: response.status,
      at: Date.now(),
    })
    return response
  }

  private async performStop(): Promise<void> {
    if (!this.httpServer) return
    await this.httpServer.stop(true)
    this.httpServer = null
  }
}

async function enforceBodyLimit(request: Request, requestId: string): Promise<Request | Response> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    return Number(contentLength) > MAX_BODY_BYTES ? payloadTooLarge(requestId) : request
  }
  if (!request.body) return request

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const result = await reader.read()
    if (result.done) break
    total += result.value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      return payloadTooLarge(requestId)
    }
    chunks.push(result.value)
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
  })
}

function payloadTooLarge(requestId: string): Response {
  return jsonError(413, 'PayloadTooLarge', `请求体超过 ${MAX_BODY_BYTES} 字节限制`, requestId)
}

function jsonError(status: number, code: string, message: string, requestId: string): Response {
  return Response.json(
    { code, message },
    {
      status,
      headers: { 'X-Request-Id': requestId },
    },
  )
}

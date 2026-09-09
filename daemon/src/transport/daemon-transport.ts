import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { MAX_BODY_BYTES } from '../http-body'
import { jsonResponse, serializeJson } from '../json-response'
import { emitRequestFact } from '../request-fact'
import { logHttpIn, logHttpOut } from '../request-logger'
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
    const start = Date.now()
    let bodyBytes = 0
    let response: Response
    try {
      const boundedRequest = await enforceBodyLimit(request, requestId)
      bodyBytes = boundedRequest.bodyBytes
      if ('response' in boundedRequest) {
        logHttpIn(requestId, method, path, bodyBytes, undefined)
        logHttpOut(
          requestId,
          method,
          path,
          boundedRequest.response.status,
          Date.now() - start,
          boundedRequest.responseBytes,
          boundedRequest.errorBody,
        )
        response = boundedRequest.response
      } else {
        response = await this.config.app.fetch(boundedRequest.request)
      }
    } catch (error) {
      console.error(`[daemon-transport] rid=${requestId} internal error:`, error)
      const failure = jsonError(400, 'InternalError', 'Internal error', requestId)
      logHttpIn(requestId, method, path, bodyBytes, undefined)
      logHttpOut(
        requestId,
        method,
        path,
        400,
        Date.now() - start,
        failure.responseBytes,
        failure.errorBody,
        error instanceof Error ? error : undefined,
      )
      response = failure.response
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

type BodyLimitResult =
  | { request: Request; bodyBytes: number }
  | {
      response: Response
      bodyBytes: number
      responseBytes: number
      errorBody: string
    }

async function enforceBodyLimit(request: Request, requestId: string): Promise<BodyLimitResult> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsedLength = Number(contentLength)
    const bodyBytes = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : 0
    return bodyBytes > MAX_BODY_BYTES
      ? { ...payloadTooLarge(requestId), bodyBytes }
      : { request: withMeasuredBodyBytes(request, bodyBytes), bodyBytes }
  }
  if (!request.body) return { request: withMeasuredBodyBytes(request, 0), bodyBytes: 0 }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const result = await reader.read()
    if (result.done) break
    total += result.value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      return { ...payloadTooLarge(requestId), bodyBytes: total }
    }
    chunks.push(result.value)
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return {
    request: new Request(request.url, {
      method: request.method,
      headers: measuredHeaders(request.headers, total),
      body,
      signal: request.signal,
    }),
    bodyBytes: total,
  }
}

function measuredHeaders(source: Headers, bodyBytes: number): Headers {
  const headers = new Headers(source)
  headers.set('x-beecodeai-request-bytes', String(bodyBytes))
  return headers
}

function withMeasuredBodyBytes(request: Request, bodyBytes: number): Request {
  return new Request(request, { headers: measuredHeaders(request.headers, bodyBytes) })
}

function payloadTooLarge(requestId: string) {
  return jsonError(400, 'PayloadTooLarge', `请求体超过 ${MAX_BODY_BYTES} 字节限制`, requestId)
}

function jsonError(status: number, code: string, message: string, requestId: string) {
  const serialized = serializeJson({ code, message })
  return {
    response: jsonResponse(serialized, {
      status,
      headers: { 'X-Request-Id': requestId },
    }),
    responseBytes: serialized.bytes,
    errorBody: serialized.text,
  }
}

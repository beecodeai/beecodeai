/**
 * Hono fetch handler ↔ Node http handler 适配
 *
 * 将 Hono 的 Web Fetch `app.fetch(Request)` 转换为兼容 node:http 的 (req, res) 形式，
 * 以便挂载到 `http.createServer(handler)` 作为 Node HTTP listener。
 */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Hono } from 'hono'
import { emitRequestFact } from './request-fact'

export const MAX_BODY_BYTES = 10 * 1024 * 1024

/** JSON 解析失败 / Payload 过大等客户端错误 */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BadRequestError'
  }
}

/** 从请求头解析 X-Request-Id；缺失则生成 UUIDv4（wire-protocol-v4 §9.1） */
function resolveRequestId(req: IncomingMessage): string {
  const raw = req.headers['x-request-id']
  const value = Array.isArray(raw) ? raw[0] : raw
  return value?.trim() ? value : randomUUID()
}

/** 协议一致的错误响应：{ code, message } + 回显 X-Request-Id（wire-protocol-v4 §2.3/§9.1） */
function writeErrorResponse(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): void {
  if (res.headersSent) return
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Request-Id': requestId,
  })
  res.end(JSON.stringify({ code, message }))
}

export function toNodeHandler(
  app: Hono,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const requestId = resolveRequestId(req)
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const item of v) headers.append(k, item)
        else if (typeof v === 'string') headers.set(k, v)
      }

      let body: BodyInit | null = null
      const method = (req.method || 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBufferLike)
          total += buf.length
          if (total > MAX_BODY_BYTES) {
            writeErrorResponse(
              res,
              413,
              'PayloadTooLarge',
              `请求体超过 ${MAX_BODY_BYTES} 字节限制`,
              requestId,
            )
            return
          }
          chunks.push(buf)
        }
        if (chunks.length > 0) body = Buffer.concat(chunks)
      }

      const abort = new AbortController()
      const abortRequest = () => abort.abort()
      req.once('aborted', abortRequest)
      res.once('close', abortRequest)
      const request = new Request(url.toString(), {
        method,
        headers,
        body,
        signal: abort.signal,
      })
      const response = await app.fetch(request)
      emitRequestFact({
        endpointRole: 'daemon',
        requestId,
        method,
        path: url.pathname,
        status: response.status,
        at: Date.now(),
      })

      const respHeaders: Record<string, string> = {}
      response.headers.forEach((v, k) => {
        respHeaders[k] = v
      })
      res.writeHead(response.status, respHeaders)
      res.flushHeaders()
      if (!response.body) {
        res.end()
        return
      }
      const reader = response.body.getReader()
      const aborted = new Promise<{ aborted: true }>((resolve) => {
        if (abort.signal.aborted) resolve({ aborted: true })
        else
          abort.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })
      })
      try {
        while (!abort.signal.aborted) {
          const result = await Promise.race([reader.read(), aborted])
          if ('aborted' in result || result.done) break
          if (!res.write(Buffer.from(result.value))) {
            const drained = await new Promise<boolean>((resolve) => {
              let settled = false
              const onDrain = () => finish(true)
              const onAbort = () => finish(false)
              const finish = (value: boolean) => {
                if (settled) return
                settled = true
                res.off('drain', onDrain)
                abort.signal.removeEventListener('abort', onAbort)
                resolve(value)
              }
              res.once('drain', onDrain)
              abort.signal.addEventListener('abort', onAbort, { once: true })
              if (abort.signal.aborted) finish(false)
            })
            if (!drained) break
          }
        }
      } catch (error) {
        console.error(`[http-bridge] rid=${requestId} response stream failed:`, error)
        abort.abort()
        if (!res.destroyed) res.destroy()
      } finally {
        if (abort.signal.aborted) await reader.cancel().catch(() => undefined)
        else reader.releaseLock()
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    } catch (err) {
      if (err instanceof BadRequestError) {
        writeErrorResponse(res, 400, 'ParseError', err.message, requestId)
      } else {
        console.error(`[http-bridge] rid=${requestId} 内部错误:`, err)
        if (err instanceof Error && err.stack) console.error(err.stack)
        writeErrorResponse(res, 500, 'InternalError', '内部错误', requestId)
      }
    }
  }
}

/** 解析 Hono Request 的 JSON body，空体返回 {} */
export async function parseHonoJsonBody(req: Request): Promise<unknown> {
  const text = await req.text()
  if (!text?.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new BadRequestError('JSON 解析失败')
  }
}

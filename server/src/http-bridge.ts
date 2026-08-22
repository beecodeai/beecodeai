import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Hono } from 'hono'
import { handleAttachmentStreamUpload } from './attachment-stream-upload.js'
import type { ServerDependencies } from './dependencies.js'
import { emitRequestFact } from './request-fact.js'
export const MAX_BODY_BYTES = 10 * 1024 * 1024
function writeError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): void {
  res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': requestId })
  res.end(JSON.stringify({ code, message }))
}
export function toNodeHandler(
  app: Hono,
  deps: ServerDependencies,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const rawId = req.headers['x-request-id']
    const requestId = (Array.isArray(rawId) ? rawId[0] : rawId)?.trim() || randomUUID()
    const requestController = new AbortController()
    const abortRequest = () => {
      if (!res.writableEnded) requestController.abort()
    }
    res.once('close', abortRequest)
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
      if (req.method === 'POST' && url.pathname === '/api/attachment/upload') {
        if (!req.headers['content-type']?.startsWith('multipart/form-data')) {
          req.resume()
          const status = 400
          writeError(
            res,
            status,
            'InvalidParams',
            'Attachment upload requires multipart/form-data',
            requestId,
          )
          emitRequestFact({
            endpointRole: 'server',
            requestId,
            method: req.method,
            path: url.pathname,
            status,
            at: Date.now(),
          })
          return
        }
        const status = await handleAttachmentStreamUpload(req, res, deps, requestId)
        emitRequestFact({
          endpointRole: 'server',
          requestId,
          method: req.method,
          path: url.pathname,
          status,
          at: Date.now(),
        })
        return
      }
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item)
        } else if (value !== undefined) headers.set(key, value)
      }
      headers.set('x-request-id', requestId)
      const chunks: Buffer[] = []
      let size = 0
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBufferLike)
          size += buffer.length
          if (size > MAX_BODY_BYTES) {
            writeError(res, 413, 'PayloadTooLarge', 'Request body too large', requestId)
            return
          }
          chunks.push(buffer)
        }
      }
      const response = await app.fetch(
        new Request(url, {
          method: req.method ?? 'GET',
          headers,
          body: chunks.length ? Buffer.concat(chunks) : null,
          signal: requestController.signal,
        }),
      )
      emitRequestFact({
        endpointRole: 'server',
        requestId,
        method: req.method ?? 'GET',
        path: url.pathname,
        status: response.status,
        at: Date.now(),
      })
      const responseHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value
      })
      responseHeaders['x-request-id'] = requestId
      res.writeHead(response.status, responseHeaders)
      if (!response.body) {
        res.end()
        return
      }
      const body = Readable.fromWeb(response.body as never)
      const cancelBody = () => {
        if (!res.writableEnded) body.destroy(new Error('HTTP client disconnected'))
      }
      res.once('close', cancelBody)
      try {
        await pipeline(body, res)
      } finally {
        res.off('close', cancelBody)
      }
    } catch (error) {
      if (res.headersSent || res.destroyed || res.writableEnded) return
      console.error('HTTP bridge failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      writeError(res, 500, 'InternalError', 'Internal error', requestId)
    } finally {
      res.off('close', abortRequest)
    }
  }
}

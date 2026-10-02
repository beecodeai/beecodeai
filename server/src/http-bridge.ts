import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { handleAttachmentStreamUpload } from './attachment-stream-upload.js'
import {
  CLIENT_IP_HEADER,
  type ClientIpMode,
  DEFAULT_CLIENT_IP_MODE,
  resolveSourceIp,
} from './client-ip.js'
import { computers } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import { publicRpcError } from './http-observability.js'
import { authenticateRpcRequest, type RequestAuth } from './human-request-auth.js'
import { serializeJson } from './json-response.js'
import { emitRequestFact } from './request-fact.js'
import { logHttpIn, logHttpOut } from './request-logger.js'
export const MAX_BODY_BYTES = 10 * 1024 * 1024
async function resolveCreatedByUserId(
  deps: ServerDependencies,
  auth: RequestAuth,
): Promise<number> {
  if (auth.humanPrincipal) return auth.humanPrincipal.userId
  const computerId = auth.agentPrincipal?.computerId ?? auth.computerPrincipal?.computerId
  if (computerId === undefined)
    throw new RpcError('AuthenticationRequired', 'Authentication is required', undefined, 401)
  const [row] = await deps.db.orm
    .select({ ownerUserId: computers.ownerUserId })
    .from(computers)
    .where(eq(computers.id, computerId))
    .limit(1)
  if (!row)
    throw new RpcError('AuthenticationRequired', 'Authentication is required', undefined, 401)
  return Number(row.ownerUserId)
}

function writeError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  requestId: string,
): { bytes: number; text: string } {
  const serialized = serializeJson({ code, message })
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(serialized.bytes),
    'x-request-id': requestId,
  })
  res.end(serialized.text)
  return serialized
}
export function toNodeHandler(
  app: Hono,
  deps: ServerDependencies,
  options: { clientIpMode?: ClientIpMode } = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const clientIpMode = options.clientIpMode ?? DEFAULT_CLIENT_IP_MODE
  return async (req, res) => {
    const start = Date.now()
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
        let createdByUserId: number
        try {
          const auth = await authenticateRpcRequest(deps, 'attachment/upload', 'human-or-agent', {
            ...(typeof req.headers.authorization === 'string'
              ? { authorization: req.headers.authorization }
              : {}),
            ...(typeof req.headers['x-beecodeai-caller-session-id'] === 'string'
              ? { callerSession: req.headers['x-beecodeai-caller-session-id'] }
              : {}),
          })
          createdByUserId = await resolveCreatedByUserId(deps, auth)
        } catch (error) {
          req.resume()
          const rpcError = publicRpcError(error, requestId, url.pathname)
          const status = rpcError.httpStatus ?? errorCodeToHttpStatus(rpcError.code)
          const reqBytes = Number(req.headers['content-length'])
          const actualReqBytes = Number.isSafeInteger(reqBytes) && reqBytes >= 0 ? reqBytes : 0
          logHttpIn(requestId, req.method, url.pathname, actualReqBytes)
          const serialized = writeError(res, status, rpcError.code, rpcError.message, requestId)
          logHttpOut(
            requestId,
            req.method,
            url.pathname,
            status,
            Date.now() - start,
            serialized.bytes,
            serialized.text,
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
        if (!req.headers['content-type']?.startsWith('multipart/form-data')) {
          req.resume()
          const status = 400
          const reqBytes = Number(req.headers['content-length'])
          const actualReqBytes = Number.isSafeInteger(reqBytes) && reqBytes >= 0 ? reqBytes : 0
          logHttpIn(requestId, req.method, url.pathname, actualReqBytes)
          const serialized = writeError(
            res,
            status,
            'InvalidParams',
            'Attachment upload requires multipart/form-data',
            requestId,
          )
          logHttpOut(
            requestId,
            req.method,
            url.pathname,
            status,
            Date.now() - start,
            serialized.bytes,
            serialized.text,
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
        const status = await handleAttachmentStreamUpload(
          req,
          res,
          deps,
          requestId,
          createdByUserId,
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
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item)
        } else if (value !== undefined) headers.set(key, value)
      }
      headers.set('x-request-id', requestId)
      // 客户端全部头已复制完，这里必须覆盖/删除同名头，防客户端伪造
      const sourceIp = resolveSourceIp(req, clientIpMode)
      if (sourceIp === undefined) headers.delete(CLIENT_IP_HEADER)
      else headers.set(CLIENT_IP_HEADER, sourceIp)
      const chunks: Buffer[] = []
      let size = 0
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBufferLike)
          size += buffer.length
          if (size > MAX_BODY_BYTES) {
            logHttpIn(requestId, req.method ?? 'POST', url.pathname, size)
            const serialized = writeError(
              res,
              413,
              'PayloadTooLarge',
              'Request body too large',
              requestId,
            )
            logHttpOut(
              requestId,
              req.method ?? 'POST',
              url.pathname,
              413,
              Date.now() - start,
              serialized.bytes,
              serialized.text,
            )
            return
          }
          chunks.push(buffer)
        }
      }
      headers.set('x-beecodeai-request-bytes', String(size))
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
      const method = req.method ?? 'GET'
      const path = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
      const serialized = writeError(res, 500, 'InternalError', 'Internal error', requestId)
      logHttpOut(
        requestId,
        method,
        path,
        500,
        Date.now() - start,
        serialized.bytes,
        serialized.text,
      )
    } finally {
      res.off('close', abortRequest)
    }
  }
}

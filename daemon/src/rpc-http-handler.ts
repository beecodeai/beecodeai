import { randomUUID } from 'node:crypto'
import type { Context as HonoContext } from 'hono'
import { isBinaryResult } from './binary-result'
import { BadRequestError, parseHonoJsonBody } from './http-body'
import { jsonResponse, serializeJson } from './json-response'
import { logHttpIn, logHttpOut } from './request-logger'
import { ResponseLifecycle } from './response-lifecycle'
import { daemonMethodRequiresComputer } from './route-audience'
import type { Router } from './router'
import { errorCodeToHttpStatus, makeHandlerCtx, RpcError } from './rpc'
import type { SessionRegistry } from './session/registry'

export function buildErrorBody(code: string, message: string, data?: unknown): unknown {
  if (code === 'InternalError') return { code, message: 'Internal error' }
  return data === undefined ? { code, message } : { code, message, data }
}

export function getClientIp(req: Request): string | undefined {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0]?.trim()
  return req.headers.get('x-real-ip') ?? undefined
}

export function requestBodyBytes(req: Request): number {
  const raw = req.headers.get('x-beecodeai-request-bytes') ?? req.headers.get('content-length')
  const bytes = raw === null ? 0 : Number(raw)
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0
}

export async function dispatchRpc(
  c: HonoContext,
  registry: SessionRegistry,
  router: Router,
  authenticateComputer: (authorization: string | null) => void,
): Promise<Response> {
  const start = Date.now()
  const scope = c.req.param('scope')
  const moduleName = c.req.param('module') ?? ''
  const action = c.req.param('action') ?? ''
  const rpcMethod = scope ? `${scope}/${moduleName}/${action}` : `${moduleName}/${action}`
  const httpMethod = c.req.method
  const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
  const path = new URL(c.req.url).pathname
  const clientIp = getClientIp(c.req.raw)
  let reqBytes = requestBodyBytes(c.req.raw)

  let body: unknown
  try {
    if (router.has(rpcMethod) && daemonMethodRequiresComputer(rpcMethod))
      authenticateComputer(c.req.raw.headers.get('authorization'))
    const parsed = await parseHonoJsonBody(c.req.raw)
    body = parsed.body
    reqBytes = parsed.bodyBytes
  } catch (error) {
    if (error instanceof BadRequestError) reqBytes = error.bodyBytes
    if (error instanceof RpcError) {
      const status = errorCodeToHttpStatus(error.code)
      const serialized = serializeJson(buildErrorBody(error.code, error.message, error.data))
      logHttpIn(requestId, httpMethod, path, reqBytes, clientIp)
      logHttpOut(
        requestId,
        httpMethod,
        path,
        status,
        Date.now() - start,
        serialized.bytes,
        serialized.text,
      )
      return jsonResponse(serialized, {
        status,
        headers: { 'X-Request-Id': requestId },
      })
    }
    const message = error instanceof Error ? error.message : 'Parse error'
    const responseBody = buildErrorBody('ParseError', message)
    const serialized = serializeJson(responseBody)
    logHttpIn(requestId, httpMethod, path, reqBytes, clientIp)
    logHttpOut(
      requestId,
      httpMethod,
      path,
      400,
      Date.now() - start,
      serialized.bytes,
      serialized.text,
    )
    return jsonResponse(serialized, {
      status: 400,
      headers: { 'X-Request-Id': requestId },
    })
  }

  logHttpIn(requestId, httpMethod, path, reqBytes, clientIp)
  const responseLifecycle = new ResponseLifecycle()
  const ctx = makeHandlerCtx(registry, requestId, responseLifecycle.defer)

  try {
    const result = await router.dispatch(ctx, rpcMethod, (body ?? {}) as Record<string, unknown>)
    if (isBinaryResult(result)) {
      const status = result.range ? 206 : 200
      logHttpOut(requestId, httpMethod, path, status, Date.now() - start, result.sizeBytes)
      // Uint8Array 运行时是合法 BodyInit（Bun/undici 均接受且保留 Content-Length），类型收窄仅为通过 TS
      const responseBody = (result.body as BodyInit | undefined) ?? result.stream
      const headers: Record<string, string> = {
        'Content-Length': String(result.sizeBytes),
        'X-Request-Id': requestId,
      }
      if (result.range)
        headers['Content-Range'] =
          `bytes ${result.range.start}-${result.range.end}/${result.range.total}`
      if (result.acceptRanges) headers['Accept-Ranges'] = 'bytes'
      return new Response(responseBody, { status, headers })
    }
    const serialized = serializeJson(result ?? null)
    logHttpOut(requestId, httpMethod, path, 200, Date.now() - start, serialized.bytes)
    return responseLifecycle.wrap(
      jsonResponse(serialized, { status: 200, headers: { 'X-Request-Id': requestId } }),
    )
  } catch (error) {
    if (error instanceof RpcError) {
      const status = errorCodeToHttpStatus(error.code)
      const internal = error.code === 'InternalError'
      const responseBody = buildErrorBody(
        error.code,
        internal ? 'Internal error' : error.message,
        error.data,
      )
      const serialized = serializeJson(responseBody)
      logHttpOut(
        requestId,
        httpMethod,
        path,
        status,
        Date.now() - start,
        serialized.bytes,
        serialized.text,
        internal ? error : undefined,
      )
      return jsonResponse(serialized, { status, headers: { 'X-Request-Id': requestId } })
    }
    console.error(`[rpc] handler error: method=${rpcMethod} rid=${requestId}: ${String(error)}`)
    const serialized = serializeJson(buildErrorBody('InternalError', 'Internal error'))
    logHttpOut(
      requestId,
      httpMethod,
      path,
      500,
      Date.now() - start,
      serialized.bytes,
      serialized.text,
      error instanceof Error ? error : undefined,
    )
    return jsonResponse(serialized, { status: 500, headers: { 'X-Request-Id': requestId } })
  }
}

/**
 * Hono 应用构建 — v4.1 协议
 *
 * - POST /api/{module}/{action} → router.dispatch
 * - GET  /api/daemon/status            → 健康检查（特例）
 * - 响应：200 + 裸 result；错误 { code, message, data? } + HTTP 状态码
 * - X-Request-Id: 客户端可传，服务端必回显
 * - 详细 in/out 日志
 */

import { randomUUID } from 'node:crypto'
import type { Context as HonoContext } from 'hono'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { CLAUDE_AGENT_SDK_VERSION } from './build-metadata'
import type { ComputerConfig } from './computer/config'
import type { PublicComputerConfiguration } from './computer/control-plane'
import type { RegisterSnapshot } from './computer/register-controller'
import { authenticateComputerRequest } from './computer/request-auth'
import { getEnv } from './env-config'
import { errorMessage } from './error-utils'
import { BadRequestError, parseHonoJsonBody } from './http-body'
import { jsonResponse, serializeJson } from './json-response'
import { logHttpIn, logHttpOut, logHttpStreamOut } from './request-logger'
import type { PsiHealth } from './resources/resource-monitor'
import { countResponseBody } from './response-byte-counter'
import type { Router } from './router'
import { classifyHandlerError, errorCodeToHttpStatus, makeHandlerCtx, RpcError } from './rpc'
import { buildErrorBody, dispatchRpc, getClientIp, requestBodyBytes } from './rpc-http-handler'
import {
  WORKFILE_UPLOAD_CHUNK_MAX_BYTES,
  WorkfileUploadService,
} from './services/workfile-upload-service'
import type { SessionRegistry } from './session/registry'
import type { SessionManager } from './session-manager/session-manager'

export interface AppDeps {
  registry: SessionRegistry
  router: Router
  instanceId: string
  buildId?: string
  sessionManager?: SessionManager
  /** 可选：获取 ResourceMonitor PSI 健康状态（monitor 未启动时不传） */
  getResourceMonitorHealth?: () => PsiHealth | null
  getComputerControlStatus?: () => {
    configuration: PublicComputerConfiguration
    register: RegisterSnapshot
  }
  getComputerConfig?: () => ComputerConfig | null
  /** 测试注入；缺省使用真实磁盘实现。 */
  workfileUpload?: WorkfileUploadService
}

/** 大文件上传路由的错误出口：与 RPC 路由同一种 JSON 错误形状。 */
function uploadErrorResponse(input: {
  error: unknown
  requestId: string
  method: string
  path: string
  startedAt: number
  reqBytes: number
  inboundLogged: boolean
}): Response {
  const rpcError = input.error instanceof RpcError ? input.error : classifyHandlerError(input.error)
  const internal = rpcError.code === 'InternalError'
  const status = errorCodeToHttpStatus(rpcError.code)
  const serialized = serializeJson(
    buildErrorBody(rpcError.code, internal ? 'Internal error' : rpcError.message, rpcError.data),
  )
  if (!input.inboundLogged)
    logHttpIn(input.requestId, input.method, input.path, input.reqBytes, undefined)
  logHttpOut(
    input.requestId,
    input.method,
    input.path,
    status,
    Date.now() - input.startedAt,
    serialized.bytes,
    serialized.text,
    input.error instanceof Error && (internal || !(input.error instanceof RpcError))
      ? input.error
      : undefined,
  )
  return jsonResponse(serialized, {
    status,
    headers: { 'X-Request-Id': input.requestId },
  })
}

export function buildApp(deps: AppDeps): Hono {
  const { registry, router } = deps
  const app = new Hono()
  if (process.platform === 'win32' && process.env.BEECODEAI_DESKTOP_ELEVATED === '0') {
    console.info('BeeCodeAI daemon: running with a Medium token')
  }
  const corsMiddleware = cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    exposeHeaders: ['X-Request-Id'],
  })

  app.use('*', (c, next) =>
    c.req.path === '/api/daemon/workfile/read' ? next() : corsMiddleware(c, next),
  )

  // GET /api/daemon/status — 健康检查（特例，唯一 GET 端点）
  app.get('/api/daemon/status', (c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const computerControl = deps.getComputerControlStatus?.()
    const body: Record<string, unknown> = {
      status: 'ok',
      computerId: computerControl?.configuration.computerId ?? null,
      instanceId: deps.instanceId,
      ...(deps.buildId ? { buildId: deps.buildId } : {}),
      sdkVersion: CLAUDE_AGENT_SDK_VERSION,
      activeQueries: registry.activeCount,
      env: getEnv(),
    }
    if (computerControl) body.computerControl = computerControl
    if (process.platform === 'win32' && process.env.BEECODEAI_DESKTOP_ELEVATED !== undefined) {
      body.elevated = process.env.BEECODEAI_DESKTOP_ELEVATED === '1'
    }
    const health = deps.getResourceMonitorHealth?.()
    if (health) {
      body.resourceMonitor = { psi: health }
    }
    return c.json(body, 200, { 'X-Request-Id': requestId })
  })

  app.post('/api/daemon/session/messagesStream', async (c) => {
    const start = Date.now()
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    let reqBytes = requestBodyBytes(c.req.raw)
    let inboundLogged = false
    let opened: Awaited<ReturnType<SessionManager['openMessageStream']>>
    try {
      authenticateComputerRequest(
        c.req.raw.headers.get('authorization'),
        deps.getComputerConfig?.() ?? null,
      )
      const parsed = await parseHonoJsonBody(c.req.raw)
      const raw = parsed.body
      reqBytes = parsed.bodyBytes
      logHttpIn(requestId, method, path, reqBytes, getClientIp(c.req.raw))
      inboundLogged = true
      opened = (await router.dispatch(
        makeHandlerCtx(registry, requestId),
        'daemon/session/messagesStream',
        (raw ?? {}) as Record<string, unknown>,
      )) as Awaited<ReturnType<SessionManager['openMessageStream']>>
    } catch (error) {
      if (error instanceof BadRequestError) reqBytes = error.bodyBytes
      if (!inboundLogged) logHttpIn(requestId, method, path, reqBytes, getClientIp(c.req.raw))
      const rpcError = error instanceof RpcError ? error : classifyHandlerError(error)
      const internal = rpcError.code === 'InternalError'
      const status = errorCodeToHttpStatus(rpcError.code)
      const body = buildErrorBody(
        rpcError.code,
        internal ? 'Internal error' : rpcError.message,
        rpcError.data,
      )
      const serialized = serializeJson(body)
      logHttpOut(
        requestId,
        method,
        path,
        status,
        Date.now() - start,
        serialized.bytes,
        serialized.text,
        error instanceof Error && (internal || !(error instanceof RpcError)) ? error : undefined,
      )
      return jsonResponse(serialized, {
        status,
        headers: { 'X-Request-Id': requestId },
      })
    }

    const abort = () => opened.close()
    c.req.raw.signal.addEventListener('abort', abort, { once: true })
    c.header('X-Request-Id', requestId)
    let producerFailed = false
    const response = streamSSE(c, async (stream) => {
      try {
        for await (const event of opened.events) {
          await stream.writeSSE({
            id: String(event.seq),
            event: 'session-message',
            data: JSON.stringify(event),
          })
        }
      } catch (error) {
        producerFailed = true
        console.error(`[session-message-sse] stream failed: ${errorMessage(error)}`)
      } finally {
        c.req.raw.signal.removeEventListener('abort', abort)
        opened.close()
      }
    })
    return countResponseBody(response, (bytes, termination) => {
      const observedTermination =
        termination === 'completed' && producerFailed ? 'failed' : termination
      logHttpStreamOut(
        requestId,
        method,
        path,
        response.status,
        Date.now() - start,
        bytes,
        observedTermination,
      )
    })
  })

  // /api RPC routes
  const uploadService = deps.workfileUpload ?? new WorkfileUploadService()

  app.post('/api/daemon/workfile/upload/start', async (c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const startedAt = Date.now()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    let reqBytes = requestBodyBytes(c.req.raw)
    let inboundLogged = false
    try {
      authenticateComputerRequest(
        c.req.raw.headers.get('authorization'),
        deps.getComputerConfig?.() ?? null,
      )
      const parsed = await parseHonoJsonBody(c.req.raw)
      reqBytes = parsed.bodyBytes
      logHttpIn(requestId, method, path, reqBytes, getClientIp(c.req.raw))
      inboundLogged = true
      const raw = (parsed.body ?? {}) as Record<string, unknown>
      const result = await uploadService.start(
        Number(raw.taskId),
        typeof raw.candidateName === 'string' ? raw.candidateName : '',
        Number(raw.totalBytes),
      )
      const serialized = serializeJson(result)
      logHttpOut(
        requestId,
        method,
        path,
        200,
        Date.now() - startedAt,
        serialized.bytes,
        serialized.text,
      )
      return jsonResponse(serialized, { status: 200, headers: { 'X-Request-Id': requestId } })
    } catch (error) {
      if (error instanceof BadRequestError) reqBytes = error.bodyBytes
      return uploadErrorResponse({
        error,
        requestId,
        method,
        path,
        startedAt,
        reqBytes,
        inboundLogged,
      })
    }
  })

  app.post('/api/daemon/workfile/upload/chunk', async (c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const startedAt = Date.now()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    let reqBytes = requestBodyBytes(c.req.raw)
    let inboundLogged = false
    try {
      authenticateComputerRequest(
        c.req.raw.headers.get('authorization'),
        deps.getComputerConfig?.() ?? null,
      )
      const url = new URL(c.req.url)
      const rawOffset = url.searchParams.get('offset')
      const bytes = new Uint8Array(await c.req.arrayBuffer())
      reqBytes = bytes.byteLength
      logHttpIn(requestId, method, path, reqBytes, getClientIp(c.req.raw))
      inboundLogged = true
      if (bytes.byteLength > WORKFILE_UPLOAD_CHUNK_MAX_BYTES)
        throw new RpcError('PayloadTooLarge', '单个分片超过 8 MiB 上限')
      const result = await uploadService.chunk(
        Number(url.searchParams.get('taskId')),
        url.searchParams.get('canonicalPath') ?? '',
        rawOffset === null ? Number.NaN : Number(rawOffset),
        bytes,
      )
      const serialized = serializeJson(result)
      logHttpOut(
        requestId,
        method,
        path,
        200,
        Date.now() - startedAt,
        serialized.bytes,
        serialized.text,
      )
      return jsonResponse(serialized, { status: 200, headers: { 'X-Request-Id': requestId } })
    } catch (error) {
      return uploadErrorResponse({
        error,
        requestId,
        method,
        path,
        startedAt,
        reqBytes,
        inboundLogged,
      })
    }
  })

  app.post('/api/daemon/workfile/upload/cancel', async (c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const startedAt = Date.now()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    let reqBytes = requestBodyBytes(c.req.raw)
    let inboundLogged = false
    try {
      authenticateComputerRequest(
        c.req.raw.headers.get('authorization'),
        deps.getComputerConfig?.() ?? null,
      )
      const parsed = await parseHonoJsonBody(c.req.raw)
      reqBytes = parsed.bodyBytes
      logHttpIn(requestId, method, path, reqBytes, getClientIp(c.req.raw))
      inboundLogged = true
      const raw = (parsed.body ?? {}) as Record<string, unknown>
      const result = await uploadService.cancel(
        Number(raw.taskId),
        typeof raw.canonicalPath === 'string' ? raw.canonicalPath : '',
      )
      const serialized = serializeJson(result)
      logHttpOut(
        requestId,
        method,
        path,
        200,
        Date.now() - startedAt,
        serialized.bytes,
        serialized.text,
      )
      return jsonResponse(serialized, { status: 200, headers: { 'X-Request-Id': requestId } })
    } catch (error) {
      if (error instanceof BadRequestError) reqBytes = error.bodyBytes
      return uploadErrorResponse({
        error,
        requestId,
        method,
        path,
        startedAt,
        reqBytes,
        inboundLogged,
      })
    }
  })

  const handleRpcRoute = async (c: HonoContext) =>
    dispatchRpc(c, registry, router, (authorization) =>
      authenticateComputerRequest(authorization, deps.getComputerConfig?.() ?? null),
    )
  const handleMethodNotAllowed = (c: HonoContext) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const start = Date.now()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    logHttpIn(requestId, method, path, requestBodyBytes(c.req.raw), getClientIp(c.req.raw))
    const body = buildErrorBody('MethodNotAllowed', 'Method not allowed')
    const serialized = serializeJson(body)
    logHttpOut(requestId, method, path, 405, Date.now() - start, serialized.bytes, serialized.text)
    return jsonResponse(serialized, {
      status: 405,
      headers: { 'X-Request-Id': requestId, Allow: 'POST' },
    })
  }
  app.post('/api/:module/:action', handleRpcRoute)
  app.post('/api/:scope/:module/:action', handleRpcRoute)
  for (const verb of ['get', 'put', 'delete', 'patch'] as const) {
    app[verb]('/api/:module/:action', handleMethodNotAllowed)
    app[verb]('/api/:scope/:module/:action', handleMethodNotAllowed)
  }

  app.notFound((c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    const body = buildErrorBody('MethodNotFound', `Not found: ${path}`)
    const serialized = serializeJson(body)
    logHttpIn(requestId, method, path, requestBodyBytes(c.req.raw), getClientIp(c.req.raw))
    logHttpOut(requestId, method, path, 404, 0, serialized.bytes, serialized.text)
    return jsonResponse(serialized, {
      status: 404,
      headers: { 'X-Request-Id': requestId },
    })
  })

  app.onError((err, c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const message = errorMessage(err)
    console.error(`[hono error] rid=${requestId}: ${message}`)
    if (err instanceof Error && err.stack) console.error(err.stack)
    const path = new URL(c.req.url).pathname
    const method = c.req.method
    const body = buildErrorBody('InternalError', 'Internal error')
    const serialized = serializeJson(body)
    logHttpOut(requestId, method, path, 500, 0, serialized.bytes, serialized.text, err)
    return jsonResponse(serialized, {
      status: 500,
      headers: { 'X-Request-Id': requestId },
    })
  })

  return app
}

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
import { errorCodeToHttpStatus, makeHandlerCtx, RpcError } from './rpc'
import { buildErrorBody, dispatchRpc, getClientIp, requestBodyBytes } from './rpc-http-handler'
import type { SessionRegistry } from './session/registry'
import type { SessionManager } from './session-manager/session-manager'

/**
 * 安全过滤下载/展示文件名。
 *
 * 规则：
 * - 移除路径分隔符 / \
 * - 移除 ASCII 控制字符（0x00-0x1f、0x7f）
 * - 移除 Unicode 格式控制字符（\p{Cf}，如 U+202E RLO），防视觉欺骗攻击
 * - 移除首尾空格和点号（防隐藏文件）
 * - 以 Unicode code point 限制 ≤ 64 字符，超出保留扩展名截断基名
 * - 过滤后为空返回空串（调用方回退 UUID 名）
 */
export function sanitizeDownloadName(raw: string | undefined): string {
  if (!raw) return ''
  let name = raw.replace(/[/\\]/g, '')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 正则用于去除控制字符
  name = name.replace(/[\x00-\x1f\x7f]/g, '')
  name = name.replace(/\p{Cf}/gu, '')
  name = name.replace(/^[\s.]+|[\s.]+$/g, '')
  if (!name) return ''
  const chars = [...name]
  if (chars.length <= 64) return chars.join('')
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx > 0) {
    const ext = name.slice(dotIdx)
    const extLen = [...ext].length
    const maxBase = 64 - extLen
    if (maxBase > 0) {
      return [...name.slice(0, dotIdx)].slice(0, maxBase).join('') + ext
    }
    return chars.slice(0, 64).join('')
  }
  return chars.slice(0, 64).join('')
}

/**
 * RFC 5987 兼容编码 — 统一使用 filename*=UTF-8''... 格式。
 *
 * encodeURIComponent 不编码 ' ( ) *，但 RFC 5987 ext-value 的 attr-char 不包含这些字符，
 * 需要额外 percent-encode。
 */
export function rfc5987Encode(name: string): string {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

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
}

export function buildApp(deps: AppDeps): Hono {
  const { registry, router } = deps
  const app = new Hono()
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
      const rpcError =
        error instanceof RpcError ? error : new RpcError('InternalError', 'Internal error')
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
        internal && error instanceof Error ? error : undefined,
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

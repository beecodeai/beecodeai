/**
 * Hono 应用构建 — v4.1 协议
 *
 * - POST /api/{module}/{action} → router.dispatch
 * - GET  /api/status            → 健康检查（特例）
 * - 响应：200 + 裸 result；错误 { code, message, data? } + HTTP 状态码
 * - X-Request-Id: 客户端可传，服务端必回显
 * - 详细 in/out 日志
 */

import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context as HonoContext } from 'hono'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { getBeecodeaiDir, getEnv } from './env-config'
import { errorMessage } from './error-utils'
import type { ErrorCodeValue } from './errors'
import { handleUpload } from './handlers/upload'
import { parseHonoJsonBody } from './http-bridge'
import { logHttpIn, logHttpOut } from './request-logger'
import type { PsiHealth } from './resources/resource-monitor'
import type { Router } from './router'
import { errorCodeToHttpStatus, makeHandlerCtx, RpcError } from './rpc'
import type { SessionRegistry } from './session/registry'

export interface AppDeps {
  registry: SessionRegistry
  router: Router
  pkg: { version: string; dependencies: Record<string, string> }
  /** 可选：获取 ResourceMonitor PSI 健康状态（monitor 未启动时不传） */
  getResourceMonitorHealth?: () => PsiHealth | null
}

function buildErrorBody(code: ErrorCodeValue, message: string, data?: unknown): unknown {
  return data === undefined ? { code, message } : { code, message, data }
}

function getClientIp(req: Request): string | undefined {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0]?.trim()
  return req.headers.get('x-real-ip') ?? undefined
}

export function buildApp(deps: AppDeps): Hono {
  const { registry, router, pkg } = deps
  const app = new Hono()

  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'X-Request-Id'],
      exposeHeaders: ['X-Request-Id'],
    }),
  )

  // GET /api/status — 健康检查（特例，唯一 GET 端点）
  app.get('/api/status', (c) => {
    const sdkVersion =
      pkg.dependencies['@anthropic-ai/claude-agent-sdk']?.replace(/^\^/, '') ?? 'unknown'
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const body: Record<string, unknown> = {
      status: 'ok',
      version: pkg.version,
      sdk_version: sdkVersion,
      active_queries: registry.activeCount,
      env: getEnv(),
    }
    const health = deps.getResourceMonitorHealth?.()
    if (health) {
      body.resource_monitor = { psi: health }
    }
    return c.json(body, 200, { 'X-Request-Id': requestId })
  })

  // POST /api/upload — 文件上传
  app.post('/api/upload', handleUpload)

  // GET /uploads/:date/:filename — 静态文件服务
  app.get('/uploads/:date/:filename', async (c) => {
    const date = c.req.param('date')
    const filename = c.req.param('filename')

    // 安全检查：防止路径遍历
    if (!date.match(/^\d{8}$/) || !filename.match(/^[a-f0-9-]+\.\w+$/)) {
      return c.json({ code: 'InvalidParams', message: 'Invalid path' }, 400)
    }

    const filePath = join(getBeecodeaiDir(), 'uploads', date, filename)

    try {
      const fileStat = await stat(filePath)
      if (!fileStat.isFile()) {
        return c.json({ code: 'NotFound', message: 'File not found' }, 404)
      }

      const content = await readFile(filePath)
      const ext = filename.split('.').pop()?.toLowerCase() ?? ''
      const mimeMap: Record<string, string> = {
        // 图片
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        // 文本（浏览器可直接显示）
        txt: 'text/plain; charset=utf-8',
        md: 'text/markdown; charset=utf-8',
        html: 'text/html; charset=utf-8',
        css: 'text/css; charset=utf-8',
        js: 'text/javascript; charset=utf-8',
        ts: 'text/javascript; charset=utf-8',
        tsx: 'text/javascript; charset=utf-8',
        json: 'application/json; charset=utf-8',
        xml: 'application/xml; charset=utf-8',
        csv: 'text/csv; charset=utf-8',
        yaml: 'text/yaml; charset=utf-8',
        yml: 'text/yaml; charset=utf-8',
        py: 'text/x-python; charset=utf-8',
        log: 'text/plain; charset=utf-8',
        // 二进制
        pdf: 'application/pdf',
        zip: 'application/zip',
        gz: 'application/gzip',
        tar: 'application/x-tar',
      }
      const contentType = mimeMap[ext] ?? 'application/octet-stream'

      return new Response(content, {
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=31536000',
        },
      })
    } catch {
      return c.json({ code: 'NotFound', message: 'File not found' }, 404)
    }
  })

  // /api/:module/:action — 通用 RPC 分发
  const handleRpcRoute = async (c: HonoContext) => {
    return dispatchRpc(c, registry, router)
  }
  app.post('/api/:module/:action', handleRpcRoute)
  // 405 for non-POST on the same path
  for (const verb of ['get', 'put', 'delete', 'patch'] as const) {
    app[verb]('/api/:module/:action', (c) => {
      const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
      const start = Date.now()
      const path = new URL(c.req.url).pathname
      logHttpIn(requestId, c.req.method, path, null, getClientIp(c.req.raw))
      const body = buildErrorBody('MethodNotAllowed', 'Method not allowed')
      logHttpOut(requestId, 405, Date.now() - start, body)
      return c.json(body, 405, { 'X-Request-Id': requestId, Allow: 'POST' })
    })
  }

  app.notFound((c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const path = new URL(c.req.url).pathname
    const body = buildErrorBody('MethodNotFound', `Not found: ${path}`)
    logHttpOut(requestId, 404, 0, body)
    return c.json(body, 404, { 'X-Request-Id': requestId })
  })

  app.onError((err, c) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const message = errorMessage(err)
    console.error(`[hono error] rid=${requestId}: ${message}`)
    if (err instanceof Error && err.stack) console.error(err.stack)
    const body = buildErrorBody('InternalError', message)
    return c.json(body, 500, { 'X-Request-Id': requestId })
  })

  return app
}

async function dispatchRpc(
  c: HonoContext,
  registry: SessionRegistry,
  router: Router,
): Promise<Response> {
  const start = Date.now()
  const moduleName = c.req.param('module') ?? ''
  const action = c.req.param('action') ?? ''
  const method = `${moduleName}/${action}`
  const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
  const path = new URL(c.req.url).pathname
  const clientIp = getClientIp(c.req.raw)

  let body: unknown
  try {
    body = await parseHonoJsonBody(c.req.raw)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Parse error'
    const errBody = buildErrorBody('ParseError', message)
    logHttpIn(requestId, c.req.method, path, null, clientIp)
    logHttpOut(requestId, 400, Date.now() - start, errBody)
    return Response.json(errBody, { status: 400, headers: { 'X-Request-Id': requestId } })
  }

  logHttpIn(requestId, c.req.method, path, body, clientIp)

  const params = (body ?? {}) as Record<string, unknown>
  const ctx = makeHandlerCtx(registry, requestId)

  try {
    const result = await router.dispatch(ctx, method, params)
    const respBody = result ?? null
    logHttpOut(requestId, 200, Date.now() - start, respBody)
    return Response.json(respBody, { status: 200, headers: { 'X-Request-Id': requestId } })
  } catch (err) {
    if (err instanceof RpcError) {
      const status = errorCodeToHttpStatus(err.code)
      const errBody = buildErrorBody(err.code, err.message, err.data)
      logHttpOut(requestId, status, Date.now() - start, errBody)
      return Response.json(errBody, { status, headers: { 'X-Request-Id': requestId } })
    }
    const message = errorMessage(err)
    console.error(`[rpc] handler error: method=${method} rid=${requestId}`)
    const errBody = buildErrorBody('InternalError', message)
    logHttpOut(requestId, 500, Date.now() - start, errBody, err instanceof Error ? err : undefined)
    return Response.json(errBody, { status: 500, headers: { 'X-Request-Id': requestId } })
  }
}

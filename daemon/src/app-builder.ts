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
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context as HonoContext } from 'hono'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { parseInbound } from './api-helpers'
import type { PublicComputerConfiguration } from './computer/control-plane'
import type { RegisterSnapshot } from './computer/register-controller'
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
import type { SessionManager } from './session-manager/session-manager'
import { resolveContentType } from './utils/mime-resolver'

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
  pkg: { version: string; dependencies: Record<string, string> }
  sessionManager?: SessionManager
  /** 可选：获取 ResourceMonitor PSI 健康状态（monitor 未启动时不传） */
  getResourceMonitorHealth?: () => PsiHealth | null
  getComputerControlStatus?: () => {
    configuration: PublicComputerConfiguration
    register: RegisterSnapshot
  }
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
    const computerControl = deps.getComputerControlStatus?.()
    if (computerControl) body.computer_control = computerControl
    const health = deps.getResourceMonitorHealth?.()
    if (health) {
      body.resource_monitor = { psi: health }
    }
    return c.json(body, 200, { 'X-Request-Id': requestId })
  })

  // POST /api/upload — 文件上传
  app.post('/api/upload', handleUpload)

  // GET /uploads/:date/:filename — 静态文件服务（预览/下载）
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

      // 只读文件头 4KB 采样，用于 Layer 3 文本检测（避免大文件全量读内存）
      const HEADER_SIZE = 4096
      const headerSize = Math.min(fileStat.size, HEADER_SIZE)
      let headerBuf: Buffer
      if (headerSize > 0) {
        const fd = await open(filePath, 'r')
        try {
          headerBuf = Buffer.alloc(headerSize)
          await fd.read(headerBuf, 0, headerSize, 0)
        } finally {
          await fd.close()
        }
      } else {
        headerBuf = Buffer.alloc(0)
      }

      const contentType = resolveContentType(filename, headerBuf)

      const headers: Record<string, string> = {
        'Content-Type': contentType,
        'Content-Length': String(fileStat.size),
        'Cache-Control': 'public, max-age=31536000',
      }

      // 下载/展示文件名：优先取 ?name= 参数，安全过滤后通过 Content-Disposition 返回
      const rawName = c.req.query('name')
      const displayName = sanitizeDownloadName(rawName)
      const forceDownload = c.req.query('download') === '1'

      if (displayName) {
        const encoded = rfc5987Encode(displayName)
        const dispositionType = forceDownload ? 'attachment' : 'inline'
        headers['Content-Disposition'] = `${dispositionType}; filename*=UTF-8''${encoded}`
      } else if (contentType === 'application/octet-stream') {
        const encoded = rfc5987Encode(filename)
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encoded}`
      }

      // stream 返回，避免大文件 OOM
      const body = createReadStream(filePath)
      return new Response(body as unknown as BodyInit, { headers })
    } catch {
      return c.json({ code: 'NotFound', message: 'File not found' }, 404)
    }
  })

  app.post('/api/daemon/session/messages-stream', async (c) => {
    let opened: Awaited<ReturnType<SessionManager['openMessageStream']>>
    try {
      if (!deps.sessionManager) throw new RpcError('MethodNotFound', 'Message stream unavailable')
      const raw = await parseHonoJsonBody(c.req.raw)
      const params = parseInbound(
        'daemon/session/messages-stream',
        z
          .object({
            session_id: z.string().min(1).max(256),
            after_seq: z.number().int().nonnegative().default(0),
          })
          .strict(),
        raw ?? {},
      )
      opened = await deps.sessionManager.openMessageStream(params)
    } catch (error) {
      if (error instanceof RpcError)
        return c.json(
          buildErrorBody(error.code, error.message, error.data),
          errorCodeToHttpStatus(error.code) as 400 | 403 | 404 | 405 | 409 | 410 | 413 | 500 | 504,
        )
      return c.json(buildErrorBody('InternalError', errorMessage(error)), 500)
    }

    const abort = () => opened.close()
    c.req.raw.signal.addEventListener('abort', abort, { once: true })
    return streamSSE(c, async (stream) => {
      try {
        for await (const event of opened.events) {
          await stream.writeSSE({
            id: String(event.seq),
            event: 'session-message',
            data: JSON.stringify(event),
          })
        }
      } catch (error) {
        console.error(`[session-message-sse] stream failed: ${errorMessage(error)}`)
      } finally {
        c.req.raw.signal.removeEventListener('abort', abort)
        opened.close()
      }
    })
  })

  // /api RPC routes
  const handleRpcRoute = async (c: HonoContext) => dispatchRpc(c, registry, router)
  const handleMethodNotAllowed = (c: HonoContext) => {
    const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
    const start = Date.now()
    const path = new URL(c.req.url).pathname
    logHttpIn(requestId, c.req.method, path, null, getClientIp(c.req.raw))
    const body = buildErrorBody('MethodNotAllowed', 'Method not allowed')
    logHttpOut(requestId, 405, Date.now() - start, body)
    return c.json(body, 405, { 'X-Request-Id': requestId, Allow: 'POST' })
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

/**
 * 请求/响应 body 含 secret 的 credential 方法：日志只统计字节数，不输出 body 内容。
 * list/delete 响应为公开元数据，可正常记录。
 */
const CREDENTIAL_NO_BODY_LOG_METHODS: ReadonlySet<string> = new Set([
  'credential/get',
  'credential/create',
  'credential/update',
])

async function dispatchRpc(
  c: HonoContext,
  registry: SessionRegistry,
  router: Router,
): Promise<Response> {
  const start = Date.now()
  const scope = c.req.param('scope')
  const moduleName = c.req.param('module') ?? ''
  const action = c.req.param('action') ?? ''
  const method = scope ? `${scope}/${moduleName}/${action}` : `${moduleName}/${action}`
  const requestId = c.req.raw.headers.get('X-Request-Id') ?? randomUUID()
  const path = new URL(c.req.url).pathname
  const clientIp = getClientIp(c.req.raw)
  const redactBody = CREDENTIAL_NO_BODY_LOG_METHODS.has(method)

  let body: unknown
  try {
    body = await parseHonoJsonBody(c.req.raw)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Parse error'
    const errBody = buildErrorBody('ParseError', message)
    logHttpIn(requestId, c.req.method, path, null, clientIp, redactBody)
    logHttpOut(requestId, 400, Date.now() - start, errBody, undefined, redactBody)
    return Response.json(errBody, { status: 400, headers: { 'X-Request-Id': requestId } })
  }

  logHttpIn(requestId, c.req.method, path, body, clientIp, redactBody)

  const params = (body ?? {}) as Record<string, unknown>
  const ctx = makeHandlerCtx(registry, requestId)

  try {
    const result = await router.dispatch(ctx, method, params)
    const respBody = result ?? null
    logHttpOut(requestId, 200, Date.now() - start, respBody, undefined, redactBody)
    return Response.json(respBody, { status: 200, headers: { 'X-Request-Id': requestId } })
  } catch (err) {
    if (err instanceof RpcError) {
      const status = errorCodeToHttpStatus(err.code)
      const errBody = buildErrorBody(err.code, err.message, err.data)
      logHttpOut(requestId, status, Date.now() - start, errBody, undefined, redactBody)
      return Response.json(errBody, { status, headers: { 'X-Request-Id': requestId } })
    }
    const message = errorMessage(err)
    console.error(`[rpc] handler error: method=${method} rid=${requestId}`)
    const errBody = buildErrorBody('InternalError', message)
    logHttpOut(
      requestId,
      500,
      Date.now() - start,
      errBody,
      err instanceof Error ? err : undefined,
      redactBody,
    )
    return Response.json(errBody, { status: 500, headers: { 'X-Request-Id': requestId } })
  }
}

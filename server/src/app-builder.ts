import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { readAttachmentBinary } from './attachment-binary.js'
import { type BinaryResult, isBinaryResult } from './binary-result.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import { mapPostgresError } from './postgres-errors.js'
import { logHttp } from './request-logger.js'
import type { Router } from './router.js'
import { makeHandlerCtx } from './rpc.js'
export interface AppDeps {
  deps: ServerDependencies
  router: Router
  buildId?: string
  webRoot?: string
}
export function buildApp({ deps, router, buildId, webRoot }: AppDeps): Hono {
  const app = new Hono()
  app.use(
    '/api/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'X-Request-Id'],
      exposeHeaders: ['Content-Length'],
    }),
  )
  const binaryResponse = (result: BinaryResult, requestId: string): Response =>
    new Response(result.bytes, {
      status: 200,
      headers: {
        'content-type': result.mediaType,
        'x-request-id': requestId,
        'content-length': String(result.bytes.length),
      },
    })
  app.get('/api/attachment/:date/:file', async (ctx) => {
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const value = `${ctx.req.param('date')}/${ctx.req.param('file')}`
    logHttp(requestId, 'in', ctx.req.path, {})
    try {
      const result = await readAttachmentBinary(makeHandlerCtx(deps, requestId), value)
      logHttp(
        requestId,
        'out',
        ctx.req.path,
        { bytes: '[REDACTED]', sizeBytes: result.bytes.length },
        200,
      )
      return binaryResponse(result, requestId)
    } catch (error) {
      const mapped = mapPostgresError(error)
      const rpcError =
        mapped instanceof RpcError ? mapped : new RpcError('InternalError', 'Internal error')
      const body =
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data }
      const status = errorCodeToHttpStatus(rpcError.code)
      logHttp(requestId, 'out', ctx.req.path, body, status)
      return ctx.json(body as never, status as 400, { 'x-request-id': requestId })
    }
  })
  app.all('/api/server/health', async (ctx, next) => {
    if (ctx.req.method === 'POST') return next()
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    return ctx.json({ code: 'MethodNotAllowed', message: 'Method not allowed' }, 405, {
      'x-request-id': requestId,
    })
  })
  app.post('/api/*', async (ctx) => {
    const requestId = ctx.req.header('x-request-id') ?? crypto.randomUUID()
    const method = ctx.req.path.slice('/api/'.length)
    let params: Record<string, unknown>
    try {
      if (
        ['attachment/upload', 'daemon/attachment/upload'].includes(method) &&
        ctx.req.header('content-type')?.startsWith('multipart/form-data')
      ) {
        const form = await ctx.req.formData()
        const file = form.get('file')
        if (!(file instanceof File)) throw new Error('missing file')
        params =
          method === 'daemon/attachment/upload'
            ? {
                sessionId: Number(form.get('sessionId')),
                ...JSON.parse(String(form.get('metadata') ?? '{}')),
                bytes: new Uint8Array(await file.arrayBuffer()),
              }
            : {
                ...(form.get('taskId') ? { taskId: Number(form.get('taskId')) } : {}),
                filename: file.name,
                mediaType: file.type || 'application/octet-stream',
                bytes: new Uint8Array(await file.arrayBuffer()),
              }
      } else params = await ctx.req.json<Record<string, unknown>>()
    } catch {
      return ctx.json({ code: 'ParseError', message: 'JSON parse failed' }, 400, {
        'x-request-id': requestId,
      })
    }
    logHttp(requestId, 'in', ctx.req.path, params)
    try {
      let result = await router.dispatch(
        makeHandlerCtx(deps, requestId, ctx.req.header('x-beecodeai-session-context')),
        method,
        params,
      )
      if (method === 'server/health')
        result = { service: 'beecodeai-server', ready: true, ...(buildId ? { buildId } : {}) }
      if (isBinaryResult(result)) {
        logHttp(
          requestId,
          'out',
          ctx.req.path,
          { bytes: '[REDACTED]', sizeBytes: result.bytes.length },
          200,
        )
        return binaryResponse(result, requestId)
      }
      logHttp(requestId, 'out', ctx.req.path, result, 200)
      return ctx.json(result as never, 200, { 'x-request-id': requestId })
    } catch (error) {
      const mapped = mapPostgresError(error)
      const rpcError =
        mapped instanceof RpcError ? mapped : new RpcError('InternalError', 'Internal error')
      const body =
        rpcError.data === undefined
          ? { code: rpcError.code, message: rpcError.message }
          : { code: rpcError.code, message: rpcError.message, data: rpcError.data }
      const status = errorCodeToHttpStatus(rpcError.code)
      logHttp(requestId, 'out', ctx.req.path, body, status)
      return ctx.json(body as never, status as 400, { 'x-request-id': requestId })
    }
  })
  const methodNotFound = (path: string) => ({
    code: 'MethodNotFound',
    message: `Method not found: ${path}`,
  })
  app.all('/api/*', (ctx) => ctx.json(methodNotFound(ctx.req.path), 404))
  if (webRoot) {
    const withStaticCache = (response: Response, path: string) => {
      const headers = new Headers(response.headers)
      const immutableAsset = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[^/]+$/.test(path)
      headers.set(
        'Cache-Control',
        immutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      )
      return new Response(response.body, { status: response.status, headers })
    }
    const staticFiles = serveStatic({ root: webRoot })
    app.use('*', async (ctx, next) => {
      if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return next()
      const response = (await staticFiles(ctx, next)) ?? ctx.res
      return response.status < 400 ? withStaticCache(response, ctx.req.path) : response
    })
    const spaIndex = serveStatic({ root: webRoot, path: 'index.html' })
    app.use('*', async (ctx, next) => {
      const path = ctx.req.path
      const pageNavigation =
        (ctx.req.method === 'GET' || ctx.req.method === 'HEAD') &&
        ctx.req.header('accept')?.includes('text/html') &&
        ctx.req.header('upgrade') === undefined &&
        !path.startsWith('/api/') &&
        !/\.[^/]+$/.test(path)
      if (!pageNavigation) return next()
      const response = (await spaIndex(ctx, next)) ?? ctx.res
      return response.status < 400 ? withStaticCache(response, 'index.html') : response
    })
  }
  app.notFound((ctx) => ctx.json(methodNotFound(ctx.req.path), 404))
  return app
}

import { Hono } from 'hono'
import { isBinaryResult } from './binary-result.js'
import type { ServerDependencies } from './dependencies.js'
import { errorCodeToHttpStatus, RpcError } from './errors.js'
import { logHttp } from './request-logger.js'
import type { Router } from './router.js'
import { makeHandlerCtx } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'
export interface AppDeps {
  deps: ServerDependencies
  router: Router
  version: string
}
export function buildApp({ deps, router, version }: AppDeps): Hono {
  const app = new Hono()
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
                session_id: String(form.get('session_id') ?? ''),
                ...JSON.parse(String(form.get('metadata') ?? '{}')),
                bytes: new Uint8Array(await file.arrayBuffer()),
              }
            : {
                task_id: String(form.get('task_id') ?? ''),
                filename: String(form.get('filename') ?? file.name),
                media_type: String(
                  form.get('media_type') ?? (file.type || 'application/octet-stream'),
                ),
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
        makeHandlerCtx(
          deps,
          requestId,
          ctx.req.header('x-beecodeai-session-context'),
          ctx.req.header('x-beecodeai-peer-ip'),
        ),
        method,
        params,
      )
      if (method === 'server/health') result = { service: 'beecodeai-server', version, ready: true }
      if (isBinaryResult(result)) {
        logHttp(
          requestId,
          'out',
          ctx.req.path,
          { bytes: '[REDACTED]', size_bytes: result.bytes.length },
          200,
        )
        return new Response(result.bytes, {
          status: 200,
          headers: {
            'content-type': result.mediaType,
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
            'x-request-id': requestId,
            'content-length': String(result.bytes.length),
          },
        })
      }
      logHttp(requestId, 'out', ctx.req.path, result, 200)
      return ctx.json(result as never, 200, { 'x-request-id': requestId })
    } catch (error) {
      const mapped = mapSqliteError(error)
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
  app.notFound((ctx) =>
    ctx.json({ code: 'MethodNotFound', message: `Method not found: ${ctx.req.path}` }, 404),
  )
  return app
}

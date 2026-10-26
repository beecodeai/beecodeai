import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ServerDependencies } from '../dependencies.js'
import { scheduleSyncSelfAfterLogin } from '../gitea-team-sync.js'

/**
 * HTTP 总入口：OIDC 路径在现有 toNodeHandler 之前分流。
 *
 * 现有 toNodeHandler 会在交给 Hono 前把 body 读完并重建成 Request，而 oidc-provider 的
 * callback 自己从原始 req 读 body（/oauth/token）。因此 provider 与 interaction 必须在这里
 * 用 Node (req,res) 直接处理，不能进 Hono。
 *
 * 这是 createServer 的最外层 listener：必须自己兜住所有异常。畸形 request-target
 * （如 `GET http://[ HTTP/1.1`）会让 new URL 抛错，未捕获会成为 unhandledRejection 终止进程。
 */
export function createHttpDispatcher(
  deps: ServerDependencies,
  honoHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const requestId = randomUUID()
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
    } catch (error) {
      console.error('[http] invalid request target', {
        requestId,
        method: req.method ?? 'GET',
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      writeJsonError(res, 400, requestId, 'InvalidRequest', 'Invalid request URL')
      return
    }
    try {
      if (pathname.startsWith('/oauth/interaction/'))
        return await deps.oidc.handleInteraction(req, res)
      if (pathname === '/oauth/sso') return await deps.oidc.handleSso(req, res)
      if (pathname === '/.well-known/openid-configuration' || pathname.startsWith('/oauth/'))
        return await deps.oidc.handleProvider(req, res, {
          onUserinfo: (userId) => scheduleSyncSelfAfterLogin(deps.db.orm, deps.secretBox, userId),
        })
      return await honoHandler(req, res)
    } catch (error) {
      console.error('[http] dispatcher failed', {
        requestId,
        method: req.method ?? 'GET',
        path: pathname,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      })
      writeJsonError(res, 500, requestId, 'InternalError', 'Internal error')
    }
  }
}

function writeJsonError(
  res: ServerResponse,
  status: number,
  requestId: string,
  code: string,
  message: string,
): void {
  if (res.headersSent || res.writableEnded) return
  const body = JSON.stringify({ code, message })
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    'x-request-id': requestId,
  })
  res.end(body)
}

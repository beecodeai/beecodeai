import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ServerDependencies } from '../dependencies.js'

/**
 * HTTP 总入口：OIDC 路径在现有 toNodeHandler 之前分流。
 *
 * 现有 toNodeHandler 会在交给 Hono 前把 body 读完并重建成 Request，而 oidc-provider 的
 * callback 自己从原始 req 读 body（/oauth/token）。因此 provider 与 interaction 必须在这里
 * 用 Node (req,res) 直接处理，不能进 Hono。
 */
export function createHttpDispatcher(
  deps: ServerDependencies,
  honoHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
    if (pathname.startsWith('/oauth/interaction/'))
      return await deps.oidc.handleInteraction(req, res)
    if (pathname === '/oauth/sso') return await deps.oidc.handleSso(req, res)
    if (pathname === '/.well-known/openid-configuration' || pathname.startsWith('/oauth/'))
      return await deps.oidc.handleProvider(req, res)
    return await honoHandler(req, res)
  }
}

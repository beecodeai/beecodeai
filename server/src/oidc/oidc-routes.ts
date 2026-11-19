import { z } from 'zod'
import { parse, type Register } from '../business-shared.js'
import { RpcError } from '../rpc.js'
import { isAllowedRedirect, oidcRedirectUris, readOidcRuntimeConfig } from './oidc-config.js'

const ssoTicketSchema = z.object({ redirect: z.string().min(1).optional() })

/**
 * POST /api/oidc/ssoTicket：Human Bearer 换一次性 ticket。
 *
 * 方法名用 camelCase（仓库 RPC 契约），路径 = /api/oidc/ssoTicket。
 * redirect 可选，缺省 Gitea OAuth 入口；必须在白名单内（Gitea 入口或其 callback）。
 */
export function registerOidcRoutes(register: Register): void {
  register('oidc/ssoTicket', async (ctx, raw) => {
    const input = parse(ssoTicketSchema, raw)
    const principal = ctx.humanPrincipal
    if (!principal) throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
    const config = await readOidcRuntimeConfig(
      ctx.deps.db.orm,
      ctx.deps.secretBox,
      ctx.deps.publicUrl,
    )
    if (!config) throw new RpcError('OidcNotConfigured', 'OIDC 身份提供方尚未配置', undefined, 503)
    const redirect = input.redirect ?? oidcRedirectUris(config).entry
    if (!isAllowedRedirect(config, redirect))
      throw new RpcError('InvalidParams', 'redirect 不在白名单', { redirect })
    if (principal.authSessionId === undefined)
      throw new RpcError('AuthenticationRequired', '需要登录会话', undefined, 401)
    const ticket = ctx.deps.oidc.createTicket(principal.authSessionId, redirect)
    return { url: `${ctx.deps.publicUrl}/oauth/sso?ticket=${encodeURIComponent(ticket)}` }
  })
}

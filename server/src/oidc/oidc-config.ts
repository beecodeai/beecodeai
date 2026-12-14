import type { ServerOrm } from '../db/database.js'
import { normalizeGiteaBaseUrl, readGiteaConfig, validateGiteaBaseUrl } from '../gitea-config.js'
import type { SecretBox } from '../secret-box.js'

export interface OidcRuntimeConfig {
  issuer: string
  giteaUrl: string
  sourceName: string
  clientId: string
  clientSecret: string
}

/** Gitea 登录入口与其回调；两者是 OIDC 与 SSO 交接的精确 redirect 白名单。 */
export function oidcRedirectUris(config: OidcRuntimeConfig): { entry: string; callback: string } {
  const entry = `${config.giteaUrl}/user/oauth2/${config.sourceName}`
  return { entry, callback: `${entry}/callback` }
}

export function isAllowedRedirect(config: OidcRuntimeConfig, redirect: string): boolean {
  const { entry, callback } = oidcRedirectUris(config)
  return redirect === entry || redirect === callback
}

/**
 * returnTo 只接受内置 Gitea 同源页面，返回可在 Gitea 内重定向的 path + query + hash。
 *
 * 登录入口/回调本身不允许作为 returnTo：否则 OAuth 回调后又会回到登录入口，形成循环。
 * 这里只做同源与路径形状校验，真正的 Gitea 站内校验由 Gitea 自己完成。
 */
export function giteaReturnPath(config: OidcRuntimeConfig, returnTo: string): string | null {
  let target: URL
  try {
    target = new URL(returnTo)
  } catch {
    return null
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null
  if (target.username || target.password) return null
  if (target.origin !== new URL(config.giteaUrl).origin) return null
  const path = `${target.pathname}${target.search}${target.hash}`
  return isSafeGiteaReturnPath(path) ? path : null
}

/** 交接时二次校验：只接受 Gitea 站内绝对路径，不能是协议相对地址或登录入口。 */
export function isSafeGiteaReturnPath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//')) return false
  if (path.includes('\\')) return false
  return path !== '/user/oauth2' && !path.startsWith('/user/oauth2/')
}

/** 构造 Gitea 登录入口 + redirect_to；结果仍在 Gitea 同源。 */
export function giteaEntryWithReturn(entry: string, returnPath: string): string {
  const url = new URL(entry)
  url.searchParams.set('redirect_to', returnPath)
  return url.toString()
}

/**
 * OIDC 4 键任一为空即视为未配置（issuer 来自 deps.publicUrl，不新增配置项）；
 * 地址非法同样视为未配置，避免拿它去拼 redirect_uri。服务令牌不参与这里的 gating。
 */
export async function readOidcRuntimeConfig(
  orm: ServerOrm,
  box: SecretBox,
  issuer: string,
): Promise<OidcRuntimeConfig | null> {
  const { values } = await readGiteaConfig(orm, box)
  const giteaUrl = normalizeGiteaBaseUrl(values.giteaUrl)
  const { sourceName, clientId, clientSecret } = values
  if (!giteaUrl || !sourceName || !clientId || !clientSecret) return null
  if (validateGiteaBaseUrl(giteaUrl)) return null
  return { issuer, giteaUrl, sourceName, clientId, clientSecret }
}

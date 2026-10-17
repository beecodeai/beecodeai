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

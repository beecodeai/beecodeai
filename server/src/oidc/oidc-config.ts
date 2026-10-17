import type { ServerOrm } from '../db/database.js'
import type { SecretBox } from '../secret-box.js'
import { readServerConfigRows, resolveServerConfigValue } from '../server-config.js'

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

/** 4 个键任一为空即视为未配置（issuer 来自 deps.publicUrl，不新增配置项）。 */
export async function readOidcRuntimeConfig(
  orm: ServerOrm,
  box: SecretBox,
  issuer: string,
): Promise<OidcRuntimeConfig | null> {
  const rows = await readServerConfigRows(orm, box)
  const read = (key: string) => resolveServerConfigValue(key, rows, process.env).value.trim()
  const giteaUrl = read('BEECODEAI_SERVER_GITEA_URL').replace(/\/+$/, '')
  const sourceName = read('BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME')
  const clientId = read('BEECODEAI_SERVER_OIDC_CLIENT_ID')
  const clientSecret = read('BEECODEAI_SERVER_OIDC_CLIENT_SECRET')
  if (!giteaUrl || !sourceName || !clientId || !clientSecret) return null
  return { issuer, giteaUrl, sourceName, clientId, clientSecret }
}

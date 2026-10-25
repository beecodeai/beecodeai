import { hkdfSync } from 'node:crypto'
import { deriveServerKey, resolveServerSecret } from '../secret-box.js'
import { formatToken, nowSeconds, parseToken, signatureEquals, tokenSignature } from '../token.js'

export const IDP_SESSION_COOKIE = 'beecodeai_idp_session'
export const IDP_SESSION_TTL_MS = 8 * 60 * 60 * 1000
const IDP_SESSION_TTL_SECONDS = Math.floor(IDP_SESSION_TTL_MS / 1000)

/**
 * IdP 浏览器会话的 HMAC 密钥：从主密钥 HKDF 派生，salt/info 都与 SecretBox 的 AES 派生 key 不同，
 * 域分离，避免同一密钥跨用途复用。v2 把第一段从 userId 改成 authSessionId，并换域让旧 Cookie 失效。
 */
export function deriveOidcKey(info: string, secret: string = resolveServerSecret()): Buffer {
  return deriveServerKey('beecodeai-oidc', info, secret)
}

/** provider 自身 Cookie 的 KeyGrip 签名密钥；salt/info 与 idp-session HMAC 均不同。 */
export function deriveOidcCookieKeys(secret: string = resolveServerSecret()): string[] {
  return [
    Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('beecodeai-oidc-cookie', 'utf8'),
        Buffer.from('keygrip', 'utf8'),
        32,
      ),
    ).toString('base64url'),
  ]
}

const IDP_SESSION_KEY_INFO = 'idp-session-v2'

/** 签名消息带 idp\n 域，和文件访问 token 的 file\n 消息分开。 */
function signature(authSessionId: number, createdAt: number, secret: string | undefined): string {
  return tokenSignature(
    deriveOidcKey(IDP_SESSION_KEY_INFO, secret),
    `idp\n${authSessionId}.${createdAt}`,
  )
}

/** 自包含会话：<authSessionId>.<createdAt 秒>.<sig22>；不落库，重启后仍有效（主密钥稳定）。 */
export function signIdpSession(
  authSessionId: number,
  now: number = Date.now(),
  secret?: string,
): string {
  const createdAt = nowSeconds(now)
  return formatToken(authSessionId, createdAt, signature(authSessionId, createdAt, secret))
}

/** createdAt 是 token 第二段的秒级签发时间；有效期由 IDP_SESSION_TTL_SECONDS 现算。 */
export type IdpSession = { authSessionId: number; createdAt: number }

export function verifyIdpSession(
  value: string | undefined,
  now: number = Date.now(),
  secret?: string,
): IdpSession | null {
  const parsed = parseToken(value)
  if (!parsed) return null
  const { id: authSessionId, time: createdAt, signature: actual } = parsed
  if (!signatureEquals(actual, signature(authSessionId, createdAt, secret))) return null
  if (nowSeconds(now) - createdAt >= IDP_SESSION_TTL_SECONDS) return null
  return { authSessionId, createdAt }
}

export function idpSessionCookie(value: string, secure: boolean): string {
  const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${IDP_SESSION_TTL_MS / 1000}`
  return `${IDP_SESSION_COOKIE}=${value}; ${attributes}${secure ? '; Secure' : ''}`
}

/** 立即过期同名 Cookie；用于在 SSO 交接时清掉 provider 自带会话。 */
export function expiredCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

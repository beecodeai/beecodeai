import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'
import { resolveServerSecret } from '../secret-box.js'

export const IDP_SESSION_COOKIE = 'beecodeai_idp_session'
export const IDP_SESSION_TTL_MS = 8 * 60 * 60 * 1000

/**
 * IdP 浏览器会话的 HMAC 密钥：从主密钥 HKDF 派生，salt/info 都与 SecretBox 的 AES 派生 key 不同，
 * 域分离，避免同一密钥跨用途复用。
 */
export function deriveOidcKey(info: string, secret: string = resolveServerSecret()): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from('beecodeai-oidc', 'utf8'),
      Buffer.from(info, 'utf8'),
      32,
    ),
  )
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

function signature(payload: string, secret: string | undefined): string {
  return createHmac('sha256', deriveOidcKey('idp-session', secret))
    .update(payload)
    .digest('base64url')
}

/** 自包含会话：v1.<userId>.<expiresAt>.<hmac>；不落库，重启后仍有效（主密钥稳定）。 */
export function signIdpSession(userId: number, now: number = Date.now(), secret?: string): string {
  const payload = `v1.${userId}.${now + IDP_SESSION_TTL_MS}`
  return `${payload}.${signature(payload, secret)}`
}

export type IdpSession = { userId: number; expiresAt: number }

export function verifyIdpSession(
  value: string | undefined,
  now: number = Date.now(),
  secret?: string,
): IdpSession | null {
  if (!value) return null
  const parts = value.split('.')
  if (parts.length !== 4 || parts[0] !== 'v1') return null
  const userId = Number(parts[1])
  const expiresAt = Number(parts[2])
  if (!Number.isSafeInteger(userId) || userId <= 0) return null
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return null
  const expected = signature(`v1.${userId}.${expiresAt}`, secret)
  const actual = parts[3] ?? ''
  const left = Buffer.from(actual, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  return { userId, expiresAt }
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

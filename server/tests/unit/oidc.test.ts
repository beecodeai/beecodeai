import { describe, expect, it } from 'vitest'
import {
  groupClaims,
  OIDC_SUPERADMIN_GROUP,
  preferredUsername,
} from '../../src/oidc/oidc-claims.js'
import {
  giteaEntryWithReturn,
  giteaReturnPath,
  isAllowedRedirect,
  isSafeGiteaReturnPath,
  type OidcRuntimeConfig,
} from '../../src/oidc/oidc-config.js'
import {
  deriveOidcKey,
  IDP_SESSION_TTL_MS,
  idpSessionCookie,
  readCookie,
  signIdpSession,
  verifyIdpSession,
} from '../../src/oidc/oidc-session.js'
import { SSO_TICKET_TTL_MS, SsoTicketStore } from '../../src/oidc/oidc-ticket-store.js'
import { tokenSignature } from '../../src/token.js'

const SECRET = 'unit-test-secret'

describe('groupClaims', () => {
  it('only puts product superadmins in the Gitea admin group', () => {
    expect(groupClaims(true)).toEqual([OIDC_SUPERADMIN_GROUP])
    expect(groupClaims(false)).toEqual([])
  })
})

describe('preferredUsername', () => {
  it('lowercases, splits at @, and appends the unique userId', () => {
    expect(preferredUsername('Alice@Example.com', 5)).toBe('alice-5')
  })

  it('replaces illegal characters and collapses separators', () => {
    expect(preferredUsername('a.b+c@example.com', 7)).toBe('a-b-c-7')
    expect(preferredUsername('.foo..bar@example.com', 7)).toBe('foo-bar-7')
  })

  it('truncates the local part to 24 characters', () => {
    const value = preferredUsername(`${'x'.repeat(40)}@example.com`, 9)
    expect(value).toBe(`${'x'.repeat(24)}-9`)
  })

  it('falls back to an a-prefix when nothing usable remains', () => {
    expect(preferredUsername('@@@', 3)).toBe('a-3')
  })

  it('keeps the result within the Gitea username limits and is unique per userId', () => {
    const first = preferredUsername('same.long.local.part@example.com', 123456789)
    const second = preferredUsername('same.long.local.part@example.com', 987654321)
    expect(first).not.toBe(second)
    expect(first.length).toBeLessThanOrEqual(35)
    expect(first).toMatch(/^[a-z0-9][a-z0-9-]*$/)
  })
})

describe('IdP session cookie', () => {
  it('round-trips a signed session carrying its issue time in seconds', () => {
    const value = signIdpSession(42, 1_000, SECRET)
    expect(value).toMatch(/^42\.1\.[A-Za-z0-9_-]{22}$/)
    expect(verifyIdpSession(value, 1_001, SECRET)).toEqual({ authSessionId: 42, createdAt: 1 })
  })

  it('rejects tampered and wrong-secret values', () => {
    const value = signIdpSession(42, 1_000, SECRET)
    expect(verifyIdpSession(`${value}x`, 1_001, SECRET)).toBeNull()
    expect(verifyIdpSession(value, 1_001, 'other-secret')).toBeNull()
    expect(verifyIdpSession('not-a-session', 1_001, SECRET)).toBeNull()
  })

  it('rejects a session whose session id or issue time was rewritten while keeping the signature', () => {
    const [, createdAt, signature] = signIdpSession(42, 1_000, SECRET).split('.')
    expect(verifyIdpSession(`43.${createdAt}.${signature}`, 1_001, SECRET)).toBeNull()
    expect(verifyIdpSession(`42.${Number(createdAt) + 1}.${signature}`, 1_001, SECRET)).toBeNull()
  })

  it('rejects a legacy userId-first cookie signed with the old idp-session key', () => {
    const legacy = `42.1.${tokenSignature(deriveOidcKey('idp-session', SECRET), '42.1')}`
    expect(verifyIdpSession(legacy, 1_001, SECRET)).toBeNull()
  })

  it('rejects a token that omits the idp domain from the signed message', () => {
    const noDomain = `42.1.${tokenSignature(deriveOidcKey('idp-session-v2', SECRET), '42.1')}`
    expect(verifyIdpSession(noDomain, 1_001, SECRET)).toBeNull()
  })

  it('rejects a session at the end of its absolute TTL', () => {
    const value = signIdpSession(42, 1_000, SECRET)
    expect(verifyIdpSession(value, 1_000 + IDP_SESSION_TTL_MS - 1, SECRET)).toEqual({
      authSessionId: 42,
      createdAt: 1,
    })
    expect(verifyIdpSession(value, 1_000 + IDP_SESSION_TTL_MS, SECRET)).toBeNull()
  })

  it('serializes cookie attributes and only adds Secure for https', () => {
    const insecure = idpSessionCookie('v', false)
    expect(insecure).toContain('HttpOnly')
    expect(insecure).toContain('SameSite=Lax')
    expect(insecure).toContain('Max-Age=28800')
    expect(insecure).not.toContain('Secure')
    expect(idpSessionCookie('v', true)).toContain('Secure')
  })

  it('reads a cookie by name', () => {
    expect(readCookie('a=1; beecodeai_idp_session=abc; b=2', 'beecodeai_idp_session')).toBe('abc')
    expect(readCookie(undefined, 'beecodeai_idp_session')).toBeUndefined()
  })
})

describe('SSO ticket store', () => {
  it('is one-time', () => {
    const store = new SsoTicketStore()
    const token = store.create(1, 'http://gitea.test/user/oauth2/beecodeai', { now: 1_000 })
    expect(store.consume(token, 1_001)).toEqual({
      authSessionId: 1,
      redirect: 'http://gitea.test/user/oauth2/beecodeai',
      expiresAt: 1_000 + SSO_TICKET_TTL_MS,
    })
    expect(store.consume(token, 1_001)).toBeNull()
  })

  it('carries the optional Gitea return path', () => {
    const store = new SsoTicketStore()
    const token = store.create(1, 'http://gitea.test/user/oauth2/beecodeai', {
      now: 1_000,
      returnToPath: '/beecodeai/repo/pulls/1?tab=files',
    })
    expect(store.consume(token, 1_001)).toEqual({
      authSessionId: 1,
      redirect: 'http://gitea.test/user/oauth2/beecodeai',
      returnToPath: '/beecodeai/repo/pulls/1?tab=files',
      expiresAt: 1_000 + SSO_TICKET_TTL_MS,
    })
  })

  it('rejects an expired ticket', () => {
    const store = new SsoTicketStore()
    const token = store.create(1, 'http://gitea.test/cb', { now: 1_000 })
    expect(store.consume(token, 1_000 + SSO_TICKET_TTL_MS + 1)).toBeNull()
  })
})

describe('redirect whitelist', () => {
  const config: OidcRuntimeConfig = {
    issuer: 'http://center.test',
    giteaUrl: 'http://gitea.test',
    sourceName: 'beecodeai',
    clientId: 'id',
    clientSecret: 'secret',
  }

  it('allows only the Gitea entry and its callback', () => {
    expect(isAllowedRedirect(config, 'http://gitea.test/user/oauth2/beecodeai')).toBe(true)
    expect(isAllowedRedirect(config, 'http://gitea.test/user/oauth2/beecodeai/callback')).toBe(true)
    expect(isAllowedRedirect(config, 'http://evil.test/callback')).toBe(false)
    expect(isAllowedRedirect(config, 'http://gitea.test/user/oauth2/beecodeai?x=1')).toBe(false)
  })
})

describe('Gitea returnTo path', () => {
  const config: OidcRuntimeConfig = {
    issuer: 'http://center.test',
    giteaUrl: 'http://gitea.test',
    sourceName: 'beecodeai',
    clientId: 'id',
    clientSecret: 'secret',
  }

  it('keeps the same-origin path, query and hash', () => {
    expect(
      giteaReturnPath(config, 'http://gitea.test/beecodeai/repo/pulls/1?tab=files#issuecomment-1'),
    ).toBe('/beecodeai/repo/pulls/1?tab=files#issuecomment-1')
    expect(giteaReturnPath(config, 'http://gitea.test/')).toBe('/')
  })

  it('rejects cross-origin, other ports, credentials and non-http URLs', () => {
    expect(giteaReturnPath(config, 'http://evil.test/repo')).toBeNull()
    expect(giteaReturnPath(config, 'http://gitea.test:8080/repo')).toBeNull()
    expect(giteaReturnPath(config, 'https://gitea.test/repo')).toBeNull()
    expect(giteaReturnPath(config, 'http://user:pass@gitea.test/repo')).toBeNull()
    expect(giteaReturnPath(config, 'javascript:alert(1)')).toBeNull()
    expect(giteaReturnPath(config, 'not-a-url')).toBeNull()
  })

  it('rejects the OAuth entry and callback to avoid a login loop', () => {
    expect(giteaReturnPath(config, 'http://gitea.test/user/oauth2')).toBeNull()
    expect(giteaReturnPath(config, 'http://gitea.test/user/oauth2/beecodeai')).toBeNull()
    expect(giteaReturnPath(config, 'http://gitea.test/user/oauth2/beecodeai/callback')).toBeNull()
  })

  it('only accepts absolute Gitea-site paths at handoff time', () => {
    expect(isSafeGiteaReturnPath('/beecodeai/repo/pulls/1?tab=files#c')).toBe(true)
    expect(isSafeGiteaReturnPath('/')).toBe(true)
    expect(isSafeGiteaReturnPath('//evil.test/repo')).toBe(false)
    expect(isSafeGiteaReturnPath('/\\evil.test/repo')).toBe(false)
    expect(isSafeGiteaReturnPath('relative')).toBe(false)
    expect(isSafeGiteaReturnPath('/user/oauth2')).toBe(false)
    expect(isSafeGiteaReturnPath('/user/oauth2/beecodeai')).toBe(false)
  })

  it('builds the Gitea entry with an encoded redirect_to', () => {
    expect(giteaEntryWithReturn('http://gitea.test/user/oauth2/beecodeai', '/a?b=1#c')).toBe(
      'http://gitea.test/user/oauth2/beecodeai?redirect_to=%2Fa%3Fb%3D1%23c',
    )
  })
})

import { describe, expect, it } from 'vitest'
import {
  constantTimeEqual,
  createSecretBox,
  DEFAULT_DEV_SECRET,
  deriveSecretKey,
  deriveServerKey,
  resolveServerSecret,
} from '../../src/secret-box.js'

const AAD = 'credentials:envText'

describe('secret-box', () => {
  const box = createSecretBox('test-secret')

  it('roundtrips empty, unicode and large plaintext', () => {
    for (const value of ['', ' ', '你好🌱', 'sk-abc.def-123', 'a'.repeat(100 * 1024)]) {
      expect(box.open(AAD, box.seal(AAD, value))).toBe(value)
    }
    expect(box.seal(AAD, '')).toBe('')
    expect(box.open(AAD, '')).toBe('')
  })

  it('produces different ciphertext for the same plaintext', () => {
    const a = box.seal(AAD, 'same')
    const b = box.seal(AAD, 'same')
    expect(a).not.toBe(b)
    expect(box.open(AAD, a)).toBe('same')
    expect(box.open(AAD, b)).toBe('same')
  })

  it('fails loud on tampering, wrong key, bad format, plaintext and AAD mismatch', () => {
    const sealed = box.seal(AAD, 'secret')
    const parts = sealed.split(':')
    const tampered = [...parts.slice(0, 4), Buffer.from('x').toString('base64url')].join(':')
    expect(() => box.open(AAD, tampered)).toThrowError('数据读取失败，请联系管理员')
    expect(() => createSecretBox('other').open(AAD, sealed)).toThrow()
    expect(() => box.open(AAD, 'enc:aes:bad')).toThrow()
    expect(() => box.open(AAD, 'plain-text')).toThrow()
    expect(() => box.open('modelProviders:apiKey', sealed)).toThrow()
    expect(() => box.open(AAD, 'enc:sm4:aaaa:bbbb:cccc')).toThrow()
  })

  it('classifies stored values', () => {
    expect(box.inspect('')).toEqual({ kind: 'empty' })
    expect(box.inspect('plain')).toEqual({ kind: 'plaintext' })
    expect(box.inspect(box.seal(AAD, 'x'))).toEqual({ kind: 'encrypted', scheme: 'aes' })
    expect(box.inspect('enc:sm4:a:b:c')).toEqual({ kind: 'unknown-scheme', scheme: 'sm4' })
  })

  it('contentChanged compares plaintext, not ciphertext', () => {
    const sealed = box.seal(AAD, 'same')
    expect(box.contentChanged(AAD, sealed, 'same')).toBe(false)
    expect(box.contentChanged(AAD, sealed, 'other')).toBe(true)
    expect(box.contentChanged(AAD, '', '')).toBe(false)
    expect(box.contentChanged(AAD, '', 'x')).toBe(true)
  })

  it('matches the frozen KDF vector', () => {
    expect(deriveSecretKey(DEFAULT_DEV_SECRET, 'aes').toString('hex')).toBe(
      '849e2e588dc4406a276f9658a723d721a752c233fba0237fc0b97e13cd394c13',
    )
  })

  it('derives domain-separated HMAC keys', () => {
    const idp = deriveServerKey('beecodeai-oidc', 'idp-session-v2', 'test-secret')
    const file = deriveServerKey('beecodeai-file-access', 'file-access-v1', 'test-secret')
    const otherInfo = deriveServerKey('beecodeai-oidc', 'other', 'test-secret')
    const otherSalt = deriveServerKey('other', 'idp-session-v2', 'test-secret')
    expect(idp).toHaveLength(32)
    expect(idp).not.toEqual(file)
    expect(idp).not.toEqual(otherInfo)
    expect(idp).not.toEqual(otherSalt)
    expect(deriveServerKey('beecodeai-oidc', 'idp-session-v2', 'test-secret')).toEqual(idp)
  })

  it('resolves the dev default outside production and fails loud in production', () => {
    expect(resolveServerSecret({})).toBe(DEFAULT_DEV_SECRET)
    expect(() => resolveServerSecret({ BEECODEAI_SERVER_ENV: 'prod' })).toThrow()
    expect(() =>
      resolveServerSecret({
        BEECODEAI_SERVER_ENV: 'prod',
        BEECODEAI_SERVER_SECRET_KEY: DEFAULT_DEV_SECRET,
      }),
    ).toThrow()
    const strong = 'x'.repeat(32)
    expect(
      resolveServerSecret({ BEECODEAI_SERVER_ENV: 'prod', BEECODEAI_SERVER_SECRET_KEY: strong }),
    ).toBe(strong)
  })

  it('constantTimeEqual compares bytes', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true)
    expect(constantTimeEqual('abc', 'abd')).toBe(false)
    expect(constantTimeEqual('abc', 'abcd')).toBe(false)
  })
})

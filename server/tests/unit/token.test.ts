import { describe, expect, it } from 'vitest'
import {
  formatToken,
  nowSeconds,
  parseToken,
  SIGNATURE_BYTES,
  signatureEquals,
  tokenSignature,
} from '../../src/token.js'

const SIG = 'A'.repeat(22)

describe('nowSeconds', () => {
  it('floors milliseconds to whole seconds', () => {
    expect(nowSeconds(0)).toBe(0)
    expect(nowSeconds(1_999)).toBe(1)
    expect(nowSeconds(2_000)).toBe(2)
  })
})

describe('tokenSignature', () => {
  it('is stable, 22 characters long and 16 bytes before base64url', () => {
    const signature = tokenSignature(Buffer.from('key'), 'payload')
    expect(signature).toBe(tokenSignature(Buffer.from('key'), 'payload'))
    expect(signature).toHaveLength(22)
    expect(Buffer.from(signature, 'base64url')).toHaveLength(SIGNATURE_BYTES)
  })

  it('changes when the key or the payload changes', () => {
    const signature = tokenSignature(Buffer.from('key'), 'payload')
    expect(tokenSignature(Buffer.from('other-key'), 'payload')).not.toBe(signature)
    expect(tokenSignature(Buffer.from('key'), 'other-payload')).not.toBe(signature)
  })
})

describe('formatToken / parseToken', () => {
  it('round-trips a three-segment token', () => {
    expect(parseToken(formatToken(7, 1_700_000_000, SIG))).toEqual({
      id: 7,
      time: 1_700_000_000,
      signature: SIG,
    })
  })

  it.each([
    ['empty', ''],
    ['two segments', '1.2'],
    ['four segments', '1.2.3.4'],
    ['zero id', `0.2.${SIG}`],
    ['leading zero id', `01.2.${SIG}`],
    ['non-numeric time', `1.x.${SIG}`],
    ['time beyond safe integer', `1.${'9'.repeat(17)}.${SIG}`],
    ['short signature', `1.2.${'A'.repeat(21)}`],
    ['long signature', `1.2.${'A'.repeat(23)}`],
    ['illegal signature character', `1.2.${'!'.repeat(22)}`],
  ])('rejects %s', (_label, value) => {
    expect(parseToken(value)).toBeNull()
  })

  it('treats an undefined value as invalid', () => {
    expect(parseToken(undefined)).toBeNull()
  })
})

describe('signatureEquals', () => {
  it('compares equal-length signatures and rejects different ones', () => {
    expect(signatureEquals(SIG, SIG)).toBe(true)
    expect(signatureEquals(SIG, 'B'.repeat(22))).toBe(false)
    expect(signatureEquals(SIG, 'A'.repeat(21))).toBe(false)
  })
})

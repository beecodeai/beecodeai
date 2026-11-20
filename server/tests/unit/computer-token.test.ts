import { describe, expect, it } from 'vitest'
import { computerTokenHash, computerTokenMatches } from '../../src/computer-token.js'

const token = '7.' + 'A'.repeat(43)

describe('computer token hash', () => {
  it('matches the sha256 digest of the full token', () => {
    expect(computerTokenMatches(computerTokenHash(token), token)).toBe(true)
    expect(computerTokenMatches(computerTokenHash('7.' + 'B'.repeat(43)), token)).toBe(false)
  })

  it('fails closed for null or non-32-byte stored hashes', () => {
    expect(computerTokenMatches(null, token)).toBe(false)
    expect(computerTokenMatches(undefined, token)).toBe(false)
    expect(computerTokenMatches(Buffer.alloc(31), token)).toBe(false)
    expect(computerTokenMatches(Buffer.alloc(33), token)).toBe(false)
  })
})

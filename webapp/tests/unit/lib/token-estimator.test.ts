import { describe, expect, it } from 'vitest'
import { estimateTokens } from '@/lib/token-estimator'

describe('estimateTokens', () => {
  it('matches the Server UTF-8 byte approximation at the 20-token boundary', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('a'.repeat(80))).toBe(20)
    expect(estimateTokens('a'.repeat(81))).toBe(21)
    expect(estimateTokens('好'.repeat(26))).toBe(20)
    expect(estimateTokens('好'.repeat(27))).toBe(21)
  })
})

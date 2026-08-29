import { describe, expect, it } from 'vitest'
import { estimateTokens } from '../../src/services/token-estimator.js'

describe('estimateTokens', () => {
  it.each([
    ['', 0],
    ['abcd', 1],
    ['abcde', 2],
    ['中文', 2],
    ['a中b', 2],
    ['，。', 2],
    ['かな', 2],
    ['한글', 2],
    ['😀👍🏽🚀', 4],
    ['e\u0301', 1],
  ])('estimates %j from its UTF-8 byte length', (text, expected) => {
    expect(estimateTokens(text)).toBe(expected)
  })

  it('handles the exact 16K boundary for long text', () => {
    expect(estimateTokens('a'.repeat(64_000))).toBe(16_000)
    expect(estimateTokens('a'.repeat(64_001))).toBe(16_001)
  })
})

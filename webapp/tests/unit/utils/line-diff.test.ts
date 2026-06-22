import { describe, expect, it } from 'vitest'
import { computeLineDiff, formatUnifiedDiff, generateUnifiedDiff } from '@/utils/line-diff'

describe('computeLineDiff', () => {
  it('returns all context for identical strings', () => {
    const diff = computeLineDiff('a\nb\nc', 'a\nb\nc')
    expect(diff).toHaveLength(3)
    expect(diff.every((l) => l.type === 'context')).toBe(true)
  })

  it('marks all lines as added when old is empty', () => {
    const diff = computeLineDiff('', 'a\nb')
    expect(diff).toHaveLength(2)
    expect(diff.every((l) => l.type === 'added')).toBe(true)
  })

  it('marks all lines as removed when new is empty', () => {
    const diff = computeLineDiff('a\nb', '')
    expect(diff).toHaveLength(2)
    expect(diff.every((l) => l.type === 'removed')).toBe(true)
  })

  it('detects a single line change', () => {
    const diff = computeLineDiff('a\nb\nc', 'a\nX\nc')
    const removed = diff.filter((l) => l.type === 'removed')
    const added = diff.filter((l) => l.type === 'added')
    expect(removed).toHaveLength(1)
    expect(removed[0].text).toBe('b')
    expect(added).toHaveLength(1)
    expect(added[0].text).toBe('X')
  })

  it('handles multi-line insertions', () => {
    const diff = computeLineDiff('a\nc', 'a\nb1\nb2\nc')
    const added = diff.filter((l) => l.type === 'added')
    expect(added).toHaveLength(2)
    expect(added[0].text).toBe('b1')
    expect(added[1].text).toBe('b2')
  })

  it('preserves line numbers for context lines', () => {
    const diff = computeLineDiff('a\nb\nc', 'a\nb\nc')
    expect(diff[0].oldLineNum).toBe(1)
    expect(diff[0].newLineNum).toBe(1)
    expect(diff[2].oldLineNum).toBe(3)
    expect(diff[2].newLineNum).toBe(3)
  })
})

describe('formatUnifiedDiff', () => {
  it('produces valid unified diff header', () => {
    const diffLines = computeLineDiff('a\nb', 'a\nX')
    const text = formatUnifiedDiff(diffLines, 'file.ts')
    expect(text).toContain('--- a/file.ts')
    expect(text).toContain('+++ b/file.ts')
    expect(text).toContain('@@')
  })

  it('includes - prefix for removed lines', () => {
    const diffLines = computeLineDiff('a\nb', 'a\nX')
    const text = formatUnifiedDiff(diffLines, 'file.ts')
    expect(text).toContain('-b')
  })

  it('includes + prefix for added lines', () => {
    const diffLines = computeLineDiff('a\nb', 'a\nX')
    const text = formatUnifiedDiff(diffLines, 'file.ts')
    expect(text).toContain('+X')
  })

  it('includes space prefix for context lines', () => {
    const diffLines = computeLineDiff('a\nb\nc', 'a\nX\nc')
    const text = formatUnifiedDiff(diffLines, 'file.ts')
    expect(text).toContain(' a')
    expect(text).toContain(' c')
  })
})

describe('generateUnifiedDiff', () => {
  it('is equivalent to computeLineDiff + formatUnifiedDiff', () => {
    const direct = generateUnifiedDiff('a\nb', 'a\nX', 'file.ts')
    const composed = formatUnifiedDiff(computeLineDiff('a\nb', 'a\nX'), 'file.ts')
    expect(direct).toBe(composed)
  })
})

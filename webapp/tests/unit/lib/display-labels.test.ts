import { describe, expect, it } from 'vitest'
import { formatTaskReference } from '@/lib/display-labels'

describe('display labels', () => {
  it('formats task references with the repo name and task id', () => {
    expect(formatTaskReference(42, 'BeeCodeAI')).toBe('BeeCodeAI#42')
  })

  it('uses an explicit unknown repo label when the repo is unavailable', () => {
    expect(formatTaskReference(42, null)).toBe('未知代码库#42')
  })
})

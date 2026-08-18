import { describe, expect, it } from 'vitest'
import { formatTaskReference, getDisplayName } from '@/lib/display-labels'

describe('display labels', () => {
  it('formats task references with the repo name and task id', () => {
    expect(formatTaskReference(42, 'BeeCodeAI')).toBe('BeeCodeAI#42')
  })

  it('uses an explicit unknown repo label when the repo is unavailable', () => {
    expect(formatTaskReference(42, null)).toBe('未知代码库#42')
  })

  it('does not expose an entity id when its name is unavailable', () => {
    expect(getDisplayName(null, '已删除 Agent')).toBe('已删除 Agent')
    expect(getDisplayName('  Agent A  ', '已删除 Agent')).toBe('Agent A')
  })
})

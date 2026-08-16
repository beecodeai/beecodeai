import { describe, expect, it } from 'vitest'
import { proposedAgentName, resolveUniqueNames } from '../../src/services/v5-import-names.js'

describe('proposedAgentName', () => {
  it('uses trimmed display name when non-empty', () => {
    expect(proposedAgentName('  GLM 5.2 ', 'glm52')).toBe('GLM 5.2')
  })

  it('falls back to agent id when display name is empty or blank', () => {
    expect(proposedAgentName('', 'glm52')).toBe('glm52')
    expect(proposedAgentName('   ', 'glm52')).toBe('glm52')
    expect(proposedAgentName(null, 'glm52')).toBe('glm52')
    expect(proposedAgentName(undefined, 'glm52')).toBe('glm52')
  })
})

describe('resolveUniqueNames', () => {
  it('passes through unique names unchanged', () => {
    const result = resolveUniqueNames([
      { key: 'a', proposed: 'one' },
      { key: 'b', proposed: 'two' },
    ])
    expect(result.names.get('a')).toBe('one')
    expect(result.names.get('b')).toBe('two')
    expect(result.renames).toEqual([])
  })

  it('trims proposed names before use', () => {
    const result = resolveUniqueNames([{ key: 'a', proposed: '  spaced  ' }])
    expect(result.names.get('a')).toBe('spaced')
  })

  it('throws when a trimmed name is empty', () => {
    expect(() => resolveUniqueNames([{ key: 'a', proposed: '' }])).toThrow(/Empty name/)
    expect(() => resolveUniqueNames([{ key: 'a', proposed: '   ' }])).toThrow(/Empty name/)
  })

  it('appends numeric suffix on case-insensitive collision (input order wins)', () => {
    const result = resolveUniqueNames([
      { key: 'a', proposed: 'GLM' },
      { key: 'b', proposed: 'glm' },
    ])
    expect(result.names.get('a')).toBe('GLM')
    expect(result.names.get('b')).toBe('glm 2')
    expect(result.renames).toEqual([{ key: 'b', from: 'glm', to: 'glm 2' }])
  })

  it('numbers multiple collisions sequentially', () => {
    const result = resolveUniqueNames([
      { key: 'a', proposed: 'X' },
      { key: 'b', proposed: 'x' },
      { key: 'c', proposed: 'X' },
    ])
    expect(result.names.get('a')).toBe('X')
    expect(result.names.get('b')).toBe('x 2')
    expect(result.names.get('c')).toBe('X 3')
  })

  it('skips suffixes that already collide with an existing name', () => {
    const result = resolveUniqueNames([
      { key: 'a', proposed: 'X' },
      { key: 'b', proposed: 'X 2' },
      { key: 'c', proposed: 'x' },
    ])
    expect(result.names.get('a')).toBe('X')
    expect(result.names.get('b')).toBe('X 2')
    // 'X 2' 已被占用，跳到 'X 3'
    expect(result.names.get('c')).toBe('x 3')
  })

  it('suffix comparison is also case-insensitive', () => {
    const result = resolveUniqueNames([
      { key: 'a', proposed: 'X' },
      { key: 'b', proposed: 'x 2' },
      { key: 'c', proposed: 'X' },
    ])
    expect(result.names.get('c')).toBe('X 3')
  })

  it('allows the same name in different tables via independent calls', () => {
    const first = resolveUniqueNames([{ key: 'a', proposed: 'default' }])
    const second = resolveUniqueNames([{ key: 'r', proposed: 'default' }])
    expect(first.names.get('a')).toBe('default')
    expect(second.names.get('r')).toBe('default')
  })
})

import { describe, expect, it } from 'vitest'
import { buildEnginePolicy, compatMaxFor, normalizeCompat } from '../../src/runtime/engine-policy'

describe('engine ordering', () => {
  const items = [{ type: 'claude' }, { type: 'codex' }, { type: 'goose' }, { type: 'pi' }]

  it('puts listed engines first by order and keeps local order for the rest', () => {
    const policy = buildEnginePolicy([
      { type: 'goose', order: 10 },
      { type: 'claude', order: 20 },
    ])
    expect(policy.order(items).map((item) => item.type)).toEqual(['goose', 'claude', 'codex', 'pi'])
  })

  it('treats duplicated/missing order as local order', () => {
    const policy = buildEnginePolicy([
      { type: 'pi', order: 10 },
      { type: 'codex', order: 10 },
      { type: 'claude' },
    ])
    expect(policy.order(items).map((item) => item.type)).toEqual(['codex', 'pi', 'claude', 'goose'])
  })

  it('without engines keeps the local order untouched', () => {
    expect(buildEnginePolicy(undefined).order(items)).toEqual(items)
  })
})

describe('compat normalization', () => {
  it('keeps valid min/max', () => {
    expect(normalizeCompat({ min: '2.0.0', max: '2.1.300' })).toEqual({
      min: '2.0.0',
      max: '2.1.300',
    })
  })

  it('drops invalid values and inverted ranges', () => {
    expect(normalizeCompat({ min: null, max: '2.1' })).toBeNull()
    expect(normalizeCompat({ min: 'latest', max: null })).toBeNull()
    expect(normalizeCompat({ min: '2.2.0', max: '2.1.0' })).toBeNull()
    expect(normalizeCompat(null)).toBeNull()
  })
})

describe('compatMaxFor', () => {
  it('applies max only to engines that accept an install version', () => {
    expect(compatMaxFor({ max: '2.1.289' }, 'claude', 'linux')).toBe('2.1.289')
    expect(compatMaxFor({ max: '2.1.289' }, 'codebuddy', 'linux')).toBe('2.1.289')
    expect(compatMaxFor({ max: '2.1.289' }, 'deepseekharness', 'win32')).toBeNull()
    expect(compatMaxFor({ max: '2.1.289' }, 'deepseekharness', 'linux')).toBe('2.1.289')
  })

  it('ignores missing/invalid/inverted compat', () => {
    expect(compatMaxFor(undefined, 'claude', 'linux')).toBeNull()
    expect(compatMaxFor({ max: 'nope' }, 'claude', 'linux')).toBeNull()
    expect(compatMaxFor({ min: '2.2.0', max: '2.1.0' }, 'claude', 'linux')).toBeNull()
  })
})

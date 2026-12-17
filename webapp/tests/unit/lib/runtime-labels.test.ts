import { describe, expect, it } from 'vitest'
import { RUNTIME_LOGOS } from '@/components/runtime-logo'
import { getRuntimeLabel, RUNTIME_NAMES } from '@/lib/runtime-labels'

const MANAGED_RUNTIME_TYPES = [
  'antigravity',
  'deepseekharness',
  'pi',
  'claude',
  'codex',
  'codebuddy',
  'opencode',
  'goose',
  'kimicode',
  'mimocode',
  'qwencode',
]

describe('Runtime 展示名目录（Web 端单点）', () => {
  it('覆盖全部受管 Runtime 类型，并与 logo 目录同键', () => {
    expect(Object.keys(RUNTIME_NAMES).sort()).toEqual([...MANAGED_RUNTIME_TYPES].sort())
    expect(Object.keys(RUNTIME_LOGOS).sort()).toEqual(Object.keys(RUNTIME_NAMES).sort())
  })

  it('getRuntimeLabel 返回目录名，未知类型回落原值', () => {
    expect(getRuntimeLabel('claude')).toBe('Claude Code')
    expect(getRuntimeLabel('pi')).toBe('Pi Coding Agent')
    expect(getRuntimeLabel('antigravity')).toBe('Google Antigravity')
    expect(getRuntimeLabel('custom-runtime')).toBe('custom-runtime')
  })
})

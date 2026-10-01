import { describe, expect, it } from 'vitest'
import {
  MEMORY_GROUPS,
  memoryGroupKey,
  memoryRowMeta,
  memoryStatusBadge,
} from '@/pages/memories/presentation'

describe('memory presentation', () => {
  it('lists the four trust groups with verified/unverified expanded by default', () => {
    expect(MEMORY_GROUPS.map((group) => group.key)).toEqual([
      'verified',
      'unverified',
      'draft',
      'forgotten',
    ])
    expect(MEMORY_GROUPS.filter((group) => group.defaultOpen).map((group) => group.key)).toEqual([
      'verified',
      'unverified',
    ])
  })

  it('groups only the four quote statuses', () => {
    expect(memoryGroupKey('verified')).toBe('verified')
    expect(memoryGroupKey('unverified')).toBe('unverified')
    expect(memoryGroupKey('draft')).toBe('draft')
    expect(memoryGroupKey('forgotten')).toBe('forgotten')
    expect(memoryGroupKey('active')).toBeNull()
  })

  it('maps badges by status and kind; active has no badge', () => {
    expect(memoryStatusBadge('verified', 'quote')?.label).toBe('已验证')
    expect(memoryStatusBadge('unverified', 'quote')?.label).toBe('未验证')
    expect(memoryStatusBadge('draft', 'quote')?.label).toBe('草稿 · 暂不生效')
    expect(memoryStatusBadge('forgotten', 'quote')?.label).toBe('已遗忘')
    expect(memoryStatusBadge('forgotten', 'reinforce')?.label).toBe('已撤回')
    expect(memoryStatusBadge('active', 'reinforce')).toBeNull()
    expect(memoryStatusBadge('active', 'forgot')).toBeNull()
  })

  it('formats row meta by active reinforce count', () => {
    expect(
      memoryRowMeta({ reinforceCount: 3, createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000 }),
    ).toContain('强化 3')
    expect(memoryRowMeta({ reinforceCount: 0, createdAt: Date.now() })).toBe('还没有强化')
  })
})

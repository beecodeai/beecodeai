import { describe, expect, it } from 'vitest'
import {
  buildSessionStateLabel,
  SESSION_STATE_SIZE,
  SESSION_STATE_VISUALS,
} from '@/components/session-state-visuals'
import type { SessionPresentationState } from '@/services/session-presentation'

const STATES: SessionPresentationState[] = [
  'starting',
  'idle',
  'running',
  'background',
  'stopping',
  'closed',
  'ended',
  'failed',
  'unknown',
]

describe('Session state visuals', () => {
  it('defines one unique icon for every canonical state', () => {
    expect(Object.keys(SESSION_STATE_VISUALS)).toEqual(STATES)
    expect(new Set(STATES.map((state) => SESSION_STATE_VISUALS[state].icon)).size).toBe(
      STATES.length,
    )
  })

  it('animates only process states', () => {
    expect(STATES.filter((state) => SESSION_STATE_VISUALS[state].motion !== 'none')).toEqual([
      'starting',
      'running',
      'stopping',
    ])
  })

  it('keeps the single shared size tier aligned with the V5 md badge', () => {
    expect(SESSION_STATE_SIZE.nameClassName).toContain('max-w-32')
    expect(SESSION_STATE_SIZE.nameClassName).toContain('text-[13px]')
    expect(SESSION_STATE_SIZE.nameClassName).toContain('leading-[14px]')
    expect(SESSION_STATE_SIZE.iconClassName).toContain('size-3.5')
  })

  it('restores the V5 hand-drawn path icons for starting and idle', () => {
    const { starting, idle } = SESSION_STATE_VISUALS
    expect(starting.icon.kind === 'path' && starting.icon.viewBox).toBe(24)
    expect(starting.icon.kind === 'path' && starting.icon.d.startsWith('M12 2v4')).toBe(true)
    expect(idle.icon.kind === 'path' && idle.icon.fill && idle.icon.viewBox).toBe(16)
  })

  it('builds the complete accessible label from canonical state and diagnostic detail', () => {
    expect(
      buildSessionStateLabel({
        state: 'unknown',
        name: '超长 Agent 名称',
        detail: 'Computer 离线 · 最后观测：执行中',
      }),
    ).toBe('超长 Agent 名称：状态未知：Computer 离线 · 最后观测：执行中')
  })
})

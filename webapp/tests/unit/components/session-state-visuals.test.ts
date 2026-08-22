import { describe, expect, it } from 'vitest'
import {
  buildSessionStateLabel,
  SESSION_STATE_SIZES,
  SESSION_STATE_VISUALS,
} from '@/components/session-state-visuals'
import type { SessionPresentationState } from '@/services/session-presentation'

const STATES: SessionPresentationState[] = [
  'starting',
  'idle',
  'running',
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

  it('keeps compact name widths in the shared size contract', () => {
    expect(SESSION_STATE_SIZES.sm.nameClassName).toContain('max-w-24')
    expect(SESSION_STATE_SIZES.md.nameClassName).toContain('max-w-32')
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

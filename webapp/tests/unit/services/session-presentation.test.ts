import { describe, expect, it } from 'vitest'
import {
  canSubmitSessionEndMutation,
  formatSessionLastKnownStatus,
  getLatestSessionProjection,
  shouldSubscribeSessionMessages,
} from '@/services/session-presentation.js'

describe('central Session presentation', () => {
  it('preserves null and not_running instead of presenting either as idle', () => {
    expect(formatSessionLastKnownStatus(null, null)).toBe('尚无执行状态')
    expect(formatSessionLastKnownStatus('not_running', 100)).toContain('未运行')
    expect(formatSessionLastKnownStatus('not_running', 100)).not.toContain('空闲')
  })

  it('shows failed as a dated last-known observation without ending an active desired Session', () => {
    expect(formatSessionLastKnownStatus('failed', 100)).toContain('最近失败')
    expect(shouldSubscribeSessionMessages({ desiredState: 'active', lastStatus: 'failed' })).toBe(
      true,
    )
    expect(canSubmitSessionEndMutation('active')).toBe(true)
  })

  it('uses desired_state, not stale last_status, to constrain end mutations and message subscription', () => {
    expect(shouldSubscribeSessionMessages({ desiredState: 'ended', lastStatus: 'idle' })).toBe(true)
    expect(canSubmitSessionEndMutation('ended')).toBe(false)
  })
})

it('selects a projection without converting last-known status into Agent current state', () => {
  const sessions = [
    {
      id: 'older',
      agentId: 'agent-a',
      createdAt: 10,
      desiredState: 'active' as const,
      lastStatus: 'idle' as const,
    },
    {
      id: 'newer',
      agentId: 'agent-a',
      createdAt: 20,
      desiredState: 'active' as const,
      lastStatus: 'failed' as const,
    },
  ]
  expect(getLatestSessionProjection(sessions, 'agent-a')).toMatchObject({
    id: 'newer',
    desiredState: 'active',
    lastStatus: 'failed',
  })
  expect(getLatestSessionProjection(sessions, 'missing')).toBeNull()
})

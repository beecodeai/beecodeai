import { describe, expect, it } from 'vitest'
import {
  canSubmitSessionEndMutation,
  deriveSessionPresentation,
  formatSessionLastKnownStatus,
  getLatestSessionProjection,
  shouldSubscribeSessionMessages,
} from '@/services/session-presentation.js'

const observedStatuses = [
  null,
  'not_running',
  'preparing',
  'idle',
  'turn_running',
  'ended',
  'failed',
] as const

describe('central Session presentation', () => {
  it('maps active desired Sessions from observed status without treating desired active as running', () => {
    const expected = {
      null: 'not-running',
      not_running: 'not-running',
      preparing: 'preparing',
      idle: 'idle',
      turn_running: 'turn-running',
      ended: 'ended',
      failed: 'failed',
    } as const

    for (const lastStatus of observedStatuses) {
      const presentation = deriveSessionPresentation({
        desiredState: 'active',
        lastStatus,
        lastStatusAt: 100,
        reachability: 'online',
      })
      expect(presentation.badgeState).toBe(expected[String(lastStatus) as keyof typeof expected])
      expect(presentation.isObservedActive).toBe(
        lastStatus === 'preparing' || lastStatus === 'turn_running',
      )
    }
  })

  it('maps ended desired Sessions to closing until an observed terminal state arrives', () => {
    for (const lastStatus of observedStatuses) {
      const presentation = deriveSessionPresentation({
        desiredState: 'ended',
        lastStatus,
        lastStatusAt: 100,
        reachability: 'online',
      })
      expect(presentation.badgeState).toBe(
        lastStatus === 'ended' ? 'ended' : lastStatus === 'failed' ? 'failed' : 'closing',
      )
      expect(presentation.isObservedActive).toBe(false)
    }
  })

  it('keeps last-known state but suppresses activity and controls when the Computer is unreachable', () => {
    for (const reachability of ['offline', 'deleted'] as const) {
      const presentation = deriveSessionPresentation({
        desiredState: 'active',
        lastStatus: 'turn_running',
        lastStatusAt: 100,
        reachability,
      })
      expect(presentation.badgeState).toBe('turn-running')
      expect(presentation.isObservedActive).toBe(false)
      expect(presentation.canInterrupt).toBe(false)
      expect(presentation.canClose).toBe(false)
      expect(presentation.canControl).toBe(false)
      expect(presentation.badgeLabel).toContain(reachability === 'offline' ? '离线' : '已删除')
      expect(presentation.lastKnownText).toContain('记录于')
    }
  })

  it('separates interrupt and close conditions', () => {
    const idle = deriveSessionPresentation({
      desiredState: 'active',
      lastStatus: 'idle',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(idle.canInterrupt).toBe(false)
    expect(idle.canClose).toBe(true)

    const running = deriveSessionPresentation({
      desiredState: 'active',
      lastStatus: 'turn_running',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(running.canInterrupt).toBe(true)
    expect(running.canClose).toBe(true)

    const unknown = deriveSessionPresentation({
      desiredState: 'active',
      lastStatus: 'turn_running',
      lastStatusAt: 100,
      reachability: 'unknown',
    })
    expect(unknown.isObservedActive).toBe(true)
    expect(unknown.canInterrupt).toBe(false)
    expect(unknown.canClose).toBe(false)
  })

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

  it('uses desiredState, not stale lastStatus, to constrain end mutations and message subscription', () => {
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

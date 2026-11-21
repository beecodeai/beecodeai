import { describe, expect, it } from 'vitest'
import {
  deriveSessionPresentation,
  formatSessionLastKnownStatus,
  getLatestSessionProjection,
} from '@/services/session-presentation.js'

describe('canonical Session presentation', () => {
  it.each([
    [null, 'starting', '启动中'],
    ['preparing', 'starting', '启动中'],
    ['idle', 'idle', '空闲'],
    ['turn_running', 'running', '运行中'],
    ['background_running', 'background', '后台任务'],
    ['turn_error', 'failed', '异常'],
    ['failed', 'failed', '异常'],
    ['not_running', 'ended', '已结束'],
    ['ended', 'closed', '已关闭'],
  ] as const)('maps active + online + %s to %s', (lastStatus, state, label) => {
    const presentation = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus,
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(presentation.state).toBe(state)
    expect(presentation.label).toBe(label)
  })

  it('describes background work as turn ended and allows interrupt', () => {
    const presentation = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'background_running',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(presentation.state).toBe('background')
    expect(presentation.label).toBe('后台任务')
    expect(presentation.detail).toContain('后台任务仍在运行')
    expect(presentation.canInterrupt).toBe(true)
    expect(presentation.isObservedActive).toBe(false)
  })

  it('explains preparing as starting, not as waiting for the next message', () => {
    const presentation = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'preparing',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(presentation.label).toBe('启动中')
    expect(presentation.detail).toContain('正在启动')
    expect(presentation.detail).not.toContain('下一条消息')
  })

  it.each(['not_running', 'ended'] as const)(
    'explains that active + online + %s will resume instead of calling it closed',
    (lastStatus) => {
      const presentation = deriveSessionPresentation({
        desiredState: 'active',
        desiredReason: null,
        lastStatus,
        lastStatusAt: 100,
        reachability: 'online',
      })
      expect(presentation.detail).toContain('重新启动')
    },
  )

  it.each(['offline', 'unknown'] as const)(
    'maps every active Session to unknown when its Computer is %s',
    (reachability) => {
      for (const lastStatus of [
        null,
        'preparing',
        'idle',
        'turn_running',
        'turn_error',
        'failed',
        'not_running',
        'ended',
      ] as const) {
        const presentation = deriveSessionPresentation({
          desiredState: 'active',
          desiredReason: null,
          lastStatus,
          lastStatusAt: 100,
          reachability,
        })
        expect(presentation.state).toBe('unknown')
        expect(presentation.detail).toContain('最后观测')
      }
    },
  )

  it.each([
    ['close', 'closed', '已关闭'],
    ['agent_paused', 'closed', '已关闭'],
    ['task_lifecycle', 'closed', '已关闭'],
    ['abandon', 'ended', '已结束'],
    ['computer_deleted', 'ended', '已结束'],
  ] as const)('uses ended reason %s after Runtime absence is confirmed', (reason, state, label) => {
    for (const lastStatus of ['not_running', 'ended', 'failed'] as const) {
      const presentation = deriveSessionPresentation({
        desiredState: 'ended',
        desiredReason: reason,
        lastStatus,
        lastStatusAt: 100,
        reachability: 'offline',
      })
      expect(presentation.state).toBe(state)
      expect(presentation.label).toBe(label)
    }
  })

  it('shows stopping only while an ended target is still observed on an online Computer', () => {
    expect(
      deriveSessionPresentation({
        desiredState: 'ended',
        desiredReason: 'close',
        lastStatus: 'idle',
        lastStatusAt: 100,
        reachability: 'online',
      }).state,
    ).toBe('stopping')
  })

  it.each([
    ['agent_paused', 'closed', '已关闭'],
    ['close', 'closed', '已关闭'],
    ['task_lifecycle', 'closed', '已关闭'],
    ['abandon', 'ended', '已结束'],
    ['computer_deleted', 'ended', '已结束'],
  ] as const)(
    'keeps the ended target state for %s on an offline Computer before Runtime absence is observed',
    (reason, state, label) => {
      for (const lastStatus of ['idle', 'turn_running'] as const) {
        const presentation = deriveSessionPresentation({
          desiredState: 'ended',
          desiredReason: reason,
          lastStatus,
          lastStatusAt: 100,
          reachability: 'offline',
        })
        expect(presentation.state).toBe(state)
        expect(presentation.label).toBe(label)
        expect(presentation.detail).toContain('电脑离线')
      }
    },
  )

  it('does not guess an ended Session state when its reason is missing', () => {
    const presentation = deriveSessionPresentation({
      desiredState: 'ended',
      desiredReason: null,
      lastStatus: 'ended',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(presentation.state).toBe('unknown')
    expect(presentation.detail).toContain('结束原因缺失')
  })

  it('distinguishes turn error from Runtime failure details without changing the main state', () => {
    const turnError = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'turn_error',
      lastStatusAt: 100,
      reachability: 'online',
    })
    const runtimeFailure = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'failed',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(turnError.state).toBe('failed')
    expect(runtimeFailure.state).toBe('failed')
    expect(turnError.detail).toContain('上一轮失败')
    expect(runtimeFailure.detail).toContain('编程引擎故障')
  })

  it('derives controls from the canonical state and keeps abandon available after close', () => {
    const running = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'turn_running',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(running).toMatchObject({ canInterrupt: true, canClose: true, canAbandon: true })

    const closed = deriveSessionPresentation({
      desiredState: 'ended',
      desiredReason: 'close',
      lastStatus: 'ended',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(closed).toMatchObject({ canInterrupt: false, canClose: false, canAbandon: true })

    const abandoned = deriveSessionPresentation({
      desiredState: 'ended',
      desiredReason: 'abandon',
      lastStatus: 'ended',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(abandoned.canAbandon).toBe(false)
  })

  it('keeps Server-owned close and abandon actions available while the Computer is offline', () => {
    const active = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'idle',
      lastStatusAt: 100,
      reachability: 'offline',
    })
    expect(active).toMatchObject({ canInterrupt: false, canClose: true, canAbandon: true })

    const closed = deriveSessionPresentation({
      desiredState: 'ended',
      desiredReason: 'close',
      lastStatus: 'ended',
      lastStatusAt: 100,
      reachability: 'offline',
    })
    expect(closed.canAbandon).toBe(true)
  })

  it('formats the full last observation without calling it current state', () => {
    expect(formatSessionLastKnownStatus(null, null)).toBe('尚无执行状态')
    expect(formatSessionLastKnownStatus('not_running', 100)).toContain('未运行')
    expect(formatSessionLastKnownStatus('turn_error', 100)).toContain('上一轮失败')
  })

  it('only calls a Runtime observed active after preparing or turn_running evidence', () => {
    const withoutObservation = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: null,
      lastStatusAt: null,
      reachability: 'online',
    })
    const preparing = deriveSessionPresentation({
      desiredState: 'active',
      desiredReason: null,
      lastStatus: 'preparing',
      lastStatusAt: 100,
      reachability: 'online',
    })
    expect(withoutObservation.isObservedActive).toBe(false)
    expect(preparing.isObservedActive).toBe(true)
  })
})

it('selects the latest Session for an Agent without discarding history elsewhere', () => {
  const sessions = [
    {
      id: 1,
      agentId: 11,
      createdAt: 10,
      desiredState: 'active' as const,
      lastStatus: 'idle' as const,
    },
    {
      id: 2,
      agentId: 11,
      createdAt: 20,
      desiredState: 'ended' as const,
      lastStatus: 'ended' as const,
    },
  ]
  expect(getLatestSessionProjection(sessions, 11)?.id).toBe(2)
  expect(getLatestSessionProjection(sessions, 99)).toBeNull()
})

/**
 * control fact → client wire event 的投影契约（任务 43414 命名统一）。
 *
 * 规则：显式列举 + fail-closed。
 * - TurnStarted / TurnEnded 事实投影成同名 client 事件；
 * - SessionTerminated 事实**不**投影（client 终态事件由 normalized 行派生，只有一个终态事件名）；
 * - 未知 fact 类型一律不投影（返回 null 并有界 warning），不得再退化成「终态」。
 */

import { describe, expect, it, vi } from 'vitest'
import { bufferEventToSessionMessageEvent } from '../../src/session/message-event'

function controlFactEvent(data: unknown) {
  return { kind: 'control_fact' as const, data } as never
}

describe('session message event projection', () => {
  it('projects TurnStarted and TurnEnded control facts under their canonical names', () => {
    expect(
      bufferEventToSessionMessageEvent(controlFactEvent({ type: 'TurnStarted', turnId: 2 }), 1, 10),
    ).toEqual({
      sessionId: 1,
      seq: 10,
      type: 'TurnStarted',
      data: { type: 'TurnStarted', turnId: 2 },
    })
    expect(
      bufferEventToSessionMessageEvent(
        controlFactEvent({ type: 'TurnEnded', outcome: 'completed', turnId: 2 }),
        1,
        11,
      ),
    ).toEqual({
      sessionId: 1,
      seq: 11,
      type: 'TurnEnded',
      data: { type: 'TurnEnded', outcome: 'completed', turnId: 2 },
    })
  })

  it('does not project the terminal fact as a second client terminal event', () => {
    expect(
      bufferEventToSessionMessageEvent(
        controlFactEvent({ type: 'SessionTerminated', reason: 'closed' }),
        1,
        13,
      ),
    ).toBeNull()
  })

  it('projects subagent activity into the session timeline without warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(
        bufferEventToSessionMessageEvent(
          controlFactEvent({ type: 'SubagentActivityChanged', active: true }),
          1,
          15,
        ),
      ).toEqual({
        sessionId: 1,
        seq: 15,
        type: 'SubagentActivityChanged',
        data: { type: 'SubagentActivityChanged', active: true },
      })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('does not project job activity into the timeline and does not warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(
        bufferEventToSessionMessageEvent(
          controlFactEvent({ type: 'JobActivityChanged', active: true }),
          1,
          16,
        ),
      ).toBeNull()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('drops an unknown control fact type instead of calling it a terminal', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      expect(
        bufferEventToSessionMessageEvent(controlFactEvent({ type: 'UnknownFact' }), 1, 14),
      ).toBeNull()
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('ignoring unknown control_fact type: UnknownFact'),
      )
    } finally {
      warn.mockRestore()
    }
  })
})

import { describe, expect, it } from 'vitest'
import { buildBriefingReminder } from '../../src/services/briefing-due-reminder'
import type { BriefingDueResponse } from '../../src/session-manager/server-client-contract'

function result(overrides: Partial<BriefingDueResponse>): BriefingDueResponse {
  return {
    due: true,
    state: 'missing',
    briefingEventId: null,
    humanEventId: 100,
    commentsSinceBriefing: 0,
    ...overrides,
  }
}

describe('buildBriefingReminder', () => {
  it('asks for a briefing when the round has none', () => {
    expect(buildBriefingReminder(44295, result({ state: 'missing' }))).toBe(
      '系统提示：本任务（44295）的所有 Agent 都已停下，用户还没收到这一轮的呈报；按系统提示词要求呈报 @ 用户。',
    )
  })

  it('points at the pending briefing and defers the action to the system prompt', () => {
    expect(
      buildBriefingReminder(44295, result({ state: 'reviewing', briefingEventId: 254052 })),
    ).toBe('系统提示：本任务（44295）有一份呈报待审（事件 254052）；按系统提示词要求审查。')
  })

  it('reports how many comments the briefing already collected when rework is due', () => {
    expect(
      buildBriefingReminder(
        44295,
        result({ state: 'rework', briefingEventId: 254052, commentsSinceBriefing: 3 }),
      ),
    ).toBe(
      '系统提示：本任务（44295）的呈报需要重做（事件 254052，之后已有 3 条评论）；按系统提示词要求重新呈报 @ 用户。',
    )
  })

  it('never reminds for settled tasks', () => {
    expect(
      buildBriefingReminder(44295, result({ due: false, state: 'settled', briefingEventId: 1 })),
    ).toBeNull()
  })

  it('does not render a briefing reminder without the briefing event id', () => {
    expect(buildBriefingReminder(44295, result({ state: 'reviewing' }))).toBeNull()
    expect(
      buildBriefingReminder(44295, result({ state: 'rework', commentsSinceBriefing: 5 })),
    ).toBeNull()
  })

  it('keeps every reminder a single line that only carries runtime facts', () => {
    for (const state of ['missing', 'reviewing', 'rework'] as const) {
      const text = buildBriefingReminder(
        44295,
        result({ state, briefingEventId: 1, commentsSinceBriefing: 3 }),
      )
      expect(text, state).toContain('系统提示：')
      expect(text, state).not.toContain('\n')
      // 动作交给系统提示词，不在提醒里重复定义呈报或审查流程。
      expect(text, state).toContain('按系统提示词要求')
      expect(text, state).not.toContain('【呈报】')
      expect(text, state).not.toContain('继续做完')
      expect(text, state).not.toContain('合并')
    }
  })
})

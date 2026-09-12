import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  type OpeningHistorySelection,
  rankOpeningCandidates,
  selectOpeningHistory,
} from '../../src/services/opening-history-selector'

function comment(id: number, content: string, authorType: 'human' | 'agent' = 'agent'): TaskEvent {
  return {
    id,
    taskId: 7,
    type: 'comment',
    authorId: authorType === 'human' ? null : 99,
    authorType,
    authorTaskId: authorType === 'human' ? null : 8,
    createdAt: id,
    content,
  }
}

function choose(
  events: TaskEvent[],
  budget: number,
  size = 40,
  marker = 10,
): OpeningHistorySelection {
  return selectOpeningHistory(events, {
    budget,
    estimateEvent: () => size,
    estimateOmission: () => marker,
  })
}

describe('selectOpeningHistory', () => {
  it('keeps P0 and lets a near Boss neighbor outrank a distant attachment', () => {
    const events: TaskEvent[] = Array.from({ length: 25 }, (_, index) =>
      comment(index + 1, `event-${index + 1}`),
    )
    events[11] = comment(12, 'boss decision', 'human')
    events[13] = comment(14, '[doc](mention://attachment/20260912/doc.md)')
    events[17] = {
      ...comment(18, 'stage'),
      type: 'workflow_action' as const,
      workflowAction: 'request-review' as const,
      oldStage: 'developing' as const,
      newStage: 'reviewing' as const,
    }

    const result = choose(events, 96, 4, 0)

    expect(result.overflow).toBe(false)
    expect(result.events.map((event) => event.id)).toContain(13)
    expect(result.events.map((event) => event.id)).not.toContain(14)
    expect(result.events.map((event) => event.id)).toEqual(
      [...result.events].sort((a, b) => a.id - b.id).map((event) => event.id),
    )
  })

  it('counts omission markers before admitting another candidate', () => {
    const events: TaskEvent[] = Array.from({ length: 25 }, (_, index) =>
      comment(index + 1, `event-${index + 1}`),
    )

    const result = choose(events, 110, 5)

    expect(result.events).toHaveLength(20)
    expect(result.omissions.length).toBeGreaterThan(0)
    expect(result.estimatedTokens).toBeLessThanOrEqual(110)
  })

  it('returns the complete ordered history without markers below the budget', () => {
    const events = [comment(2, 'second'), comment(1, 'first')].sort((a, b) => a.id - b.id)

    const result = choose(events, 100)

    expect(result.events.map((event) => event.id)).toEqual([1, 2])
    expect(result.omissions).toEqual([])
    expect(result.filtered).toBe(false)
  })

  it('does not treat attachment-looking text in a code block as an attachment anchor', () => {
    const events: TaskEvent[] = Array.from({ length: 100 }, (_, index) =>
      comment(index + 1, `event-${index + 1}`),
    )
    events[45] = comment(46, '```mention://attachment/20260912/fake.md```')
    events[50] = comment(51, '[real](mention://attachment/20260912/real.md)')
    const selected = new Set(
      events
        .slice(0, 10)
        .concat(events.slice(-10))
        .map((event) => event.id),
    )
    const ranked = rankOpeningCandidates(events, selected)
    const fake = ranked.find((candidate) => candidate.event.id === 46)
    const real = ranked.find((candidate) => candidate.event.id === 51)

    expect(fake?.rank).toBeLessThan(real?.rank ?? 0)
  })

  it('keeps the six business rank bands and distance decay deterministic', () => {
    const events: TaskEvent[] = Array.from({ length: 80 }, (_, index) =>
      comment(index + 1, `event-${index + 1}`),
    )
    events[19] = comment(20, 'boss decision', 'human')
    events[14] = {
      ...comment(15, 'stage'),
      type: 'workflow_action' as const,
      workflowAction: 'request-review' as const,
      oldStage: 'developing' as const,
      newStage: 'reviewing' as const,
    }
    events[24] = comment(25, '[middle](mention://attachment/20260912/middle.md)')
    events[29] = comment(30, '[edge](mention://attachment/20260912/edge.md)')
    events[49] = { ...events[49]!, type: 'agents_updated' as const, changes: [] }
    const selected = new Set(
      events
        .slice(0, 10)
        .concat(events.slice(-10))
        .map((event) => event.id),
    )
    const first = rankOpeningCandidates(events, selected)
    const second = rankOpeningCandidates(events, selected)
    const rank = (id: number) => first.find((candidate) => candidate.event.id === id)?.rank

    expect(first).toEqual(second)
    expect(rank(21)).toBeGreaterThan(rank(22) ?? 0)
    expect(rank(15)).toBe(90)
    expect(rank(25)).toBe(80)
    expect(rank(50)).toBe(50)
    expect(rank(40)).toBe(40)
  })

  it('keeps P0 intact when mandatory history itself exceeds the budget', () => {
    const events = Array.from({ length: 20 }, (_, index) => comment(index + 1, 'x'.repeat(100)))
    const result = selectOpeningHistory(events, {
      budget: 1,
      estimateEvent: () => 10,
      estimateOmission: () => 1,
    })

    expect(result.overflow).toBe(true)
    expect(result.events.map((event) => event.id)).toEqual(
      events
        .slice(0, 10)
        .concat(events.slice(-10))
        .map((event) => event.id),
    )
  })

  it('counts the extra marker when splitting an omission range during packing', () => {
    // 26 条：P0=首10+尾10（20 条），候选 id 11-16；id 13 是附件锚点（rank 90 高于普通邻域），
    // 装箱中它的加入会把剩余 omission 区间拆成两段，多出一个 marker（+100）——
    // 该拆段成本必须计入试算：真实 est 到 2500 收敛于 {11,12,15,16}，id 13 因
    // 2500+100(正文)+100(拆段 marker) > 2599 被跳过（若漏计拆段成本则会错选 13、est 冲到 2600）。
    const events: TaskEvent[] = Array.from({ length: 26 }, (_, index) =>
      comment(index + 1, `event-${index + 1}`),
    )
    events[12] = comment(13, '[doc](mention://attachment/20260912/doc.md)')
    const result = selectOpeningHistory(events, {
      budget: 2_599,
      estimateEvent: () => 100,
      estimateOmission: () => 100,
    })

    expect(result.overflow).toBe(false)
    const keptMid = result.events.map((event) => event.id).filter((id) => id >= 11 && id <= 16)
    expect(keptMid).toEqual([11, 12, 15, 16])
    expect(result.estimatedTokens).toBe(2_500)
  })
})

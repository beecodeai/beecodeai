import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  type OpeningHistorySelection,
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
})

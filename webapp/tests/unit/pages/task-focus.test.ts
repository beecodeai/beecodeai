import { describe, expect, it } from 'vitest'
import type { TaskSearchItem } from '@/lib/schemas/search-api'
import type { TaskEvent } from '@/lib/schemas/task-events'
import type { TaskDisplayItem } from '@/pages/tasks/task-display-items'
import {
  parseTaskFocus,
  resolveTaskFocusIndex,
  searchItemHref,
  taskFocusHref,
} from '@/pages/tasks/task-focus'

function item(id: number, content = ''): TaskDisplayItem {
  return { id, type: 'comment', content } as unknown as TaskDisplayItem
}

function reaction(id: number, target: number): TaskEvent {
  return { id, type: 'reaction', reactionToEventId: target } as unknown as TaskEvent
}

describe('parseTaskFocus', () => {
  it('parses the three anchors', () => {
    expect(parseTaskFocus('start')).toEqual({ kind: 'start' })
    expect(parseTaskFocus('event:16')).toEqual({ kind: 'event', eventId: 16 })
    expect(parseTaskFocus('attachment:2')).toEqual({ kind: 'attachment', attachmentId: 2 })
  })

  it('rejects unknown or malformed values', () => {
    expect(parseTaskFocus(null)).toBeNull()
    expect(parseTaskFocus('')).toBeNull()
    expect(parseTaskFocus('task')).toBeNull()
    expect(parseTaskFocus('event:0')).toBeNull()
    expect(parseTaskFocus('event:abc')).toBeNull()
    expect(parseTaskFocus('event:1:2')).toBeNull()
    expect(parseTaskFocus('attachment:')).toBeNull()
  })
})

describe('resolveTaskFocusIndex', () => {
  const items = [item(1, '开头'), item(2, '引用 [附件](mention://attachment/2.md)'), item(3)]
  const events = [reaction(9, 2)]

  it('maps start to the first item', () => {
    expect(resolveTaskFocusIndex({ kind: 'start' }, items, events)).toBe(0)
    expect(resolveTaskFocusIndex({ kind: 'start' }, [], events)).toBeNull()
  })

  it('maps a direct event', () => {
    expect(resolveTaskFocusIndex({ kind: 'event', eventId: 3 }, items, events)).toBe(2)
  })

  it('maps a reaction to its reviewed comment', () => {
    expect(resolveTaskFocusIndex({ kind: 'event', eventId: 9 }, items, events)).toBe(1)
  })

  it('returns null when the target is missing', () => {
    expect(resolveTaskFocusIndex({ kind: 'event', eventId: 99 }, items, events)).toBeNull()
  })

  it('finds the first item referencing the attachment', () => {
    expect(resolveTaskFocusIndex({ kind: 'attachment', attachmentId: 2 }, items, events)).toBe(1)
    expect(
      resolveTaskFocusIndex({ kind: 'attachment', attachmentId: 20 }, items, events),
    ).toBeNull()
  })
})

describe('hrefs', () => {
  it('builds task focus urls', () => {
    expect(taskFocusHref(3, { kind: 'start' })).toBe('/home/tasks/3?focus=start')
    expect(taskFocusHref(3, { kind: 'event', eventId: 16 })).toBe('/home/tasks/3?focus=event:16')
    expect(taskFocusHref(3, { kind: 'attachment', attachmentId: 2 })).toBe(
      '/home/tasks/3?focus=attachment:2',
    )
  })

  it('maps search targets to display anchors', () => {
    const base = {
      task: { id: 3 },
      match: { parts: [] },
    } as unknown as TaskSearchItem
    expect(searchItemHref({ ...base, matchTarget: { kind: 'task' } })).toBe(
      '/home/tasks/3?focus=start',
    )
    expect(searchItemHref({ ...base, matchTarget: { kind: 'event', eventId: 16 } })).toBe(
      '/home/tasks/3?focus=event:16',
    )
    expect(searchItemHref({ ...base, matchTarget: { kind: 'attachment', attachmentId: 2 } })).toBe(
      '/home/tasks/3?focus=attachment:2',
    )
  })
})

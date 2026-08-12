import { describe, expect, it, vi } from 'vitest'
import { EventCatchUpLane } from '../../src/session-manager/event-catch-up-lane'

interface Event {
  id: number
  task_id: string
  value: string
}

async function settle(lane: EventCatchUpLane<Event>) {
  await lane.waitForIdle()
}

describe('EventCatchUpLane', () => {
  it('reads through paginated history and atomically admits each validated page', async () => {
    const requests: number[] = []
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          events: [{ id: 2, task_id: 't1', value: 'a' }],
          read_through_event_id: 3,
          has_more: true,
        },
      ],
      [
        3,
        {
          events: [{ id: 5, task_id: 't1', value: 'b' }],
          read_through_event_id: 5,
          has_more: false,
        },
      ],
      [5, { events: [], read_through_event_id: 5, has_more: false }],
    ])
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage: async (after) => {
        requests.push(after)
        return pages.get(after)!
      },
      admitBatch: async (events) => admitted.push(events.map((event) => event.id)),
    })

    lane.wake()
    await settle(lane)

    expect(requests).toEqual([0, 3, 5])
    expect(admitted).toEqual([[2], [5]])
    expect(lane.maxUncommittedEventId).toBe(5)
  })

  it('deduplicates overlapping pages against drained but uncommitted admissions', async () => {
    const admitted: number[][] = []
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        events: [{ id: 4, task_id: 't1', value: 'first' }],
        read_through_event_id: 4,
        has_more: false,
      })
      .mockResolvedValueOnce({
        events: [
          { id: 4, task_id: 't1', value: 'overlap' },
          { id: 6, task_id: 't1', value: 'new' },
        ],
        read_through_event_id: 6,
        has_more: false,
      })
      .mockResolvedValue({ events: [], read_through_event_id: 6, has_more: false })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage,
      admitBatch: async (events) => admitted.push(events.map((event) => event.id)),
    })

    lane.wake()
    await settle(lane)
    lane.wake()
    await settle(lane)

    expect(fetchPage.mock.calls.map(([after]) => after)).toEqual([0, 4, 6, 6])
    expect(admitted).toEqual([[4], [6]])
  })

  it('keeps the page blocked when validation or atomic admission fails', async () => {
    const invalid = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage: async () => ({
        events: [
          { id: 3, task_id: 't1', value: 'later' },
          { id: 2, task_id: 't1', value: 'out-of-order' },
        ],
        read_through_event_id: 3,
        has_more: false,
      }),
      admitBatch: vi.fn(),
    })
    invalid.wake()
    await expect(invalid.waitForIdle()).rejects.toThrow('strictly increasing')
    expect(invalid.maxUncommittedEventId).toBe(0)

    const admit = vi.fn().mockRejectedValue(new Error('atomic admission failed'))
    const blocked = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage: async () => ({
        events: [{ id: 2, task_id: 't1', value: 'event' }],
        read_through_event_id: 2,
        has_more: false,
      }),
      admitBatch: admit,
    })
    blocked.wake()
    await expect(blocked.waitForIdle()).rejects.toThrow('atomic admission failed')
    expect(blocked.maxUncommittedEventId).toBe(0)
  })

  it('coalesces a wake arriving while a page is in flight and checks the gap again', async () => {
    let release!: () => void
    const first = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchPage = vi
      .fn()
      .mockImplementationOnce(async () => {
        await first
        return { events: [], read_through_event_id: 0, has_more: false }
      })
      .mockResolvedValue({ events: [], read_through_event_id: 0, has_more: false })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage,
      admitBatch: vi.fn(),
    })

    lane.wake()
    await Promise.resolve()
    lane.wake()
    release()
    await settle(lane)

    expect(fetchPage).toHaveBeenCalledTimes(2)
  })
})

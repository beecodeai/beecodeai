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
      sleep: async () => new Promise(() => undefined),
    })
    invalid.wake()
    await vi.waitFor(() => expect(invalid.error).toBeInstanceOf(Error))
    expect(String(invalid.error)).toContain('strictly increasing')
    expect(invalid.maxUncommittedEventId).toBe(0)
    invalid.close()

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
      sleep: async () => new Promise(() => undefined),
    })
    blocked.wake()
    await vi.waitFor(() => expect(blocked.error).toBeInstanceOf(Error))
    expect(String(blocked.error)).toContain('atomic admission failed')
    expect(blocked.maxUncommittedEventId).toBe(0)
    blocked.close()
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

describe('EventCatchUpLane fail-closed recovery', () => {
  it('rejects an unseen event at or below the requested cursor without admission', async () => {
    const admitBatch = vi.fn()
    const onError = vi.fn()
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      initialAdmittedEventIds: [5],
      fetchPage: async () => ({
        events: [{ id: 3, task_id: 't1', value: 'unseen-old' }],
        read_through_event_id: 5,
        has_more: false,
      }),
      admitBatch,
      sleep: async () => new Promise(() => undefined),
      onError,
    })

    lane.wake()
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce())

    expect(String(onError.mock.calls[0][0])).toContain('unseen event is not after requested cursor')
    expect(admitBatch).not.toHaveBeenCalled()
    expect(lane.maxUncommittedEventId).toBe(5)
    lane.close()
  })

  it('automatically retries the same cursor after admission failure without a new wake', async () => {
    const cursors: number[] = []
    const admitted: number[][] = []
    const onError = vi.fn()
    const admitBatch = vi
      .fn()
      .mockRejectedValueOnce(new Error('attachment unavailable'))
      .mockImplementationOnce(async (events: Event[]) => {
        admitted.push(events.map((event) => event.id))
      })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => 0,
      fetchPage: async (after) => {
        cursors.push(after)
        return after === 0
          ? {
              events: [{ id: 2, task_id: 't1', value: 'retry-me' }],
              read_through_event_id: 2,
              has_more: false,
            }
          : { events: [], read_through_event_id: after, has_more: false }
      },
      admitBatch,
      sleep: async () => undefined,
      onError,
    })

    lane.wake()
    await lane.waitForIdle()

    expect(onError).toHaveBeenCalledOnce()
    expect(cursors).toEqual([0, 0, 2])
    expect(admitted).toEqual([[2]])
    expect(lane.maxUncommittedEventId).toBe(2)
  })
})

describe('EventCatchUpLane durable commit release', () => {
  it('rejects release beyond the durable cursor without changing the ledger or waking', async () => {
    let persisted = 0
    const fetchPage = vi.fn(async (after: number) =>
      after === 0
        ? {
            events: [{ id: 2, task_id: 't1', value: 'event' }],
            read_through_event_id: 2,
            has_more: false,
          }
        : { events: [], read_through_event_id: after, has_more: false },
    )
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => persisted,
      fetchPage,
      admitBatch: async () => undefined,
    })
    lane.wake()
    await lane.waitForIdle()
    expect(lane.maxUncommittedEventId).toBe(2)
    expect(fetchPage).toHaveBeenCalledTimes(2)

    expect(() => lane.committed(2)).toThrow('committed event ID exceeds persisted cursor')
    expect(lane.maxUncommittedEventId).toBe(2)
    await Promise.resolve()
    expect(fetchPage).toHaveBeenCalledTimes(2)

    persisted = 2
    lane.committed(2)
    expect(lane.maxUncommittedEventId).toBe(0)
    await lane.waitForIdle()
    expect(fetchPage).toHaveBeenLastCalledWith(2)
  })

  it('releases admitted IDs only after the durable cursor advances', async () => {
    let persisted = 0
    const fetchPage = vi.fn(async (after: number) =>
      after === 0
        ? {
            events: [{ id: 2, task_id: 't1', value: 'event' }],
            read_through_event_id: 2,
            has_more: false,
          }
        : { events: [], read_through_event_id: after, has_more: false },
    )
    const lane = new EventCatchUpLane<Event>({
      sessionId: 's1',
      taskId: 't1',
      persistedCursor: () => persisted,
      fetchPage,
      admitBatch: async () => undefined,
    })
    lane.wake()
    await lane.waitForIdle()
    expect(lane.maxUncommittedEventId).toBe(2)

    persisted = 2
    lane.committed(2)
    expect(lane.maxUncommittedEventId).toBe(0)
  })
})

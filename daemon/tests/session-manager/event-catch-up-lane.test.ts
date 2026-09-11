import { describe, expect, it, vi } from 'vitest'
import { EventCatchUpLane } from '../../src/session-manager/event-catch-up-lane'

interface Event {
  id: number
  taskId: number
  value: string
}

async function settle(lane: EventCatchUpLane<Event>) {
  await lane.waitForIdle()
}

describe('EventCatchUpLane', () => {
  it('buffers opening pages until the split scan watermark is fully read', async () => {
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 1, taskId: 1013, value: 'first' }],
          pageThroughEventId: 1,
          scanHighWaterMark: 2,
          hasMore: true,
        },
      ],
      [
        1,
        {
          items: [{ id: 2, taskId: 1013, value: 'second' }],
          pageThroughEventId: 2,
          scanHighWaterMark: 2,
          hasMore: false,
        },
      ],
      [2, { items: [], pageThroughEventId: 2, scanHighWaterMark: 2, hasMore: false }],
    ])
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async (after) => pages.get(after)!,
      admitBatch: async (events) => admitted.push(events.map((event) => event.id)),
    })

    lane.wake()
    await settle(lane)

    expect(admitted).toEqual([[1, 2]])
  })

  it('freezes the opening watermark and exposes it to every admitted page', async () => {
    const openingMarks: number[] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 2, taskId: 1013, value: 'history' }],
          pageThroughEventId: 2,
          scanHighWaterMark: 2,
          hasMore: true,
        },
      ],
      [
        2,
        {
          items: [{ id: 4, taskId: 1013, value: 'live' }],
          pageThroughEventId: 4,
          scanHighWaterMark: 4,
          hasMore: false,
        },
      ],
      [4, { items: [], pageThroughEventId: 4, scanHighWaterMark: 4, hasMore: false }],
    ])
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async (after) => pages.get(after)!,
      admitBatch: async (_events, _isCurrent, openingHighWaterMark) => {
        openingMarks.push(openingHighWaterMark)
      },
    })

    lane.wake()
    await settle(lane)

    expect(openingMarks).toEqual([2, 2])
  })

  it('keeps the opening watermark stable when admission retries after the task advances', async () => {
    const openingMarks: number[] = []
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ id: 2, taskId: 1013, value: 'history' }],
        pageThroughEventId: 2,
        scanHighWaterMark: 2,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        items: [
          { id: 2, taskId: 1013, value: 'history' },
          { id: 4, taskId: 1013, value: 'live-after-failure' },
        ],
        pageThroughEventId: 4,
        scanHighWaterMark: 4,
        hasMore: false,
      })
      .mockResolvedValue({ items: [], pageThroughEventId: 4, scanHighWaterMark: 4, hasMore: false })
    const admitBatch = vi
      .fn()
      .mockImplementationOnce(
        async (_events: Event[], _isCurrent: () => boolean, openingHighWaterMark: number) => {
          openingMarks.push(openingHighWaterMark)
          throw new Error('attachment unavailable')
        },
      )
      .mockImplementationOnce(
        async (_events: Event[], _isCurrent: () => boolean, openingHighWaterMark: number) => {
          openingMarks.push(openingHighWaterMark)
        },
      )
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage,
      admitBatch,
      sleep: async () => undefined,
    })

    lane.wake()
    await settle(lane)

    expect(openingMarks).toEqual([2, 2])
  })

  it('freezes a new opening watermark for a lane reopened after close', async () => {
    const admissions: Array<{ eventId: number; openingHighWaterMark: number }> = []
    const createLane = (pages: Array<{ eventId: number; pageThroughEventId: number }>) => {
      const fetchPage = vi.fn()
      for (const page of pages) {
        fetchPage.mockResolvedValueOnce({
          items: [{ id: page.eventId, taskId: 1013, value: `event-${page.eventId}` }],
          pageThroughEventId: page.pageThroughEventId,
          scanHighWaterMark: page.pageThroughEventId,
          hasMore: false,
        })
      }
      const finalReadThroughEventId = pages.at(-1)!.pageThroughEventId
      fetchPage.mockResolvedValue({
        items: [],
        pageThroughEventId: finalReadThroughEventId,
        scanHighWaterMark: finalReadThroughEventId,
        hasMore: false,
      })
      return new EventCatchUpLane<Event>({
        sessionId: 335153,
        taskId: 1013,
        persistedCursor: () => 0,
        fetchPage,
        admitBatch: async (events, _isCurrent, openingHighWaterMark) => {
          for (const event of events) admissions.push({ eventId: event.id, openingHighWaterMark })
        },
      })
    }

    const firstGeneration = createLane([{ eventId: 2, pageThroughEventId: 2 }])
    firstGeneration.wake()
    await settle(firstGeneration)
    firstGeneration.close()

    const reopenedGeneration = createLane([
      { eventId: 5, pageThroughEventId: 5 },
      { eventId: 7, pageThroughEventId: 7 },
    ])
    reopenedGeneration.wake()
    await settle(reopenedGeneration)
    reopenedGeneration.close()

    expect(admissions).toEqual([
      { eventId: 2, openingHighWaterMark: 2 },
      { eventId: 5, openingHighWaterMark: 5 },
      { eventId: 7, openingHighWaterMark: 5 },
    ])
  })

  it('reads through paginated history and atomically admits each validated page', async () => {
    const requests: number[] = []
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 2, taskId: 1013, value: 'a' }],
          pageThroughEventId: 3,
          scanHighWaterMark: 3,
          hasMore: true,
        },
      ],
      [
        3,
        {
          items: [{ id: 5, taskId: 1013, value: 'b' }],
          pageThroughEventId: 5,
          scanHighWaterMark: 5,
          hasMore: false,
        },
      ],
      [5, { items: [], pageThroughEventId: 5, scanHighWaterMark: 5, hasMore: false }],
    ])
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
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
        items: [{ id: 4, taskId: 1013, value: 'first' }],
        pageThroughEventId: 4,
        scanHighWaterMark: 4,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        items: [
          { id: 4, taskId: 1013, value: 'overlap' },
          { id: 6, taskId: 1013, value: 'new' },
        ],
        pageThroughEventId: 6,
        scanHighWaterMark: 6,
        hasMore: false,
      })
      .mockResolvedValue({ items: [], pageThroughEventId: 6, scanHighWaterMark: 6, hasMore: false })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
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
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async () => ({
        items: [
          { id: 3, taskId: 1013, value: 'later' },
          { id: 2, taskId: 1013, value: 'out-of-order' },
        ],
        pageThroughEventId: 3,
        scanHighWaterMark: 3,
        hasMore: false,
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
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async () => ({
        items: [{ id: 2, taskId: 1013, value: 'event' }],
        pageThroughEventId: 2,
        scanHighWaterMark: 2,
        hasMore: false,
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
        return { items: [], pageThroughEventId: 0, scanHighWaterMark: 0, hasMore: false }
      })
      .mockResolvedValue({ items: [], pageThroughEventId: 0, scanHighWaterMark: 0, hasMore: false })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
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
  it('uses bounded backoff and waits for a later wake after the retry window is exhausted', async () => {
    let now = 0
    let available = false
    const delays: number[] = []
    const fetchPage = vi.fn(async () => {
      if (!available) throw new Error('server unavailable')
      return { items: [], pageThroughEventId: 0, scanHighWaterMark: 0, hasMore: false }
    })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage,
      admitBatch: vi.fn(),
      now: () => now,
      retryWindowMs: 21_101,
      sleep: async (delay) => {
        delays.push(delay)
        now += delay
      },
    })

    lane.wake()
    await lane.waitForIdle()

    expect(delays).toEqual([100, 1_000, 5_000, 15_000])
    expect(fetchPage).toHaveBeenCalledTimes(5)
    expect(lane.error).toBeInstanceOf(Error)

    available = true
    lane.wake()
    await lane.waitForIdle()
    expect(fetchPage).toHaveBeenCalledTimes(6)
    expect(lane.error).toBeNull()
  })

  it('close interrupts a pending retry wait', async () => {
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async () => {
        throw new Error('server unavailable')
      },
      admitBatch: vi.fn(),
      sleep: async () => new Promise(() => undefined),
    })

    lane.wake()
    await vi.waitFor(() => expect(lane.error).toBeInstanceOf(Error))
    lane.close()
    await lane.waitForIdle()
  })

  it('close aborts an active admission call', async () => {
    let admissionSignal: AbortSignal | undefined
    const onError = vi.fn()
    let started!: () => void
    const active = new Promise<void>((resolve) => {
      started = resolve
    })
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async (after) =>
        after === 0
          ? {
              items: [{ id: 1, taskId: 1013, value: 'attachment' }],
              pageThroughEventId: 1,
              scanHighWaterMark: 1,
              hasMore: false,
            }
          : { items: [], pageThroughEventId: after, scanHighWaterMark: after, hasMore: false },
      admitBatch: async (_events, _isCurrent, _openingHighWaterMark, signal) => {
        admissionSignal = signal
        started()
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      onError,
    })

    lane.wake()
    await active
    lane.close()
    await lane.waitForIdle()

    expect(admissionSignal?.aborted).toBe(true)
    expect(onError).not.toHaveBeenCalled()
    expect(lane.error).toBeNull()
  })

  it('rejects an unseen event at or below the requested cursor without admission', async () => {
    const admitBatch = vi.fn()
    const onError = vi.fn()
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      initialAdmittedEventIds: [5],
      fetchPage: async () => ({
        items: [{ id: 3, taskId: 1013, value: 'unseen-old' }],
        pageThroughEventId: 5,
        scanHighWaterMark: 5,
        hasMore: false,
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
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async (after) => {
        cursors.push(after)
        return after === 0
          ? {
              items: [{ id: 2, taskId: 1013, value: 'retry-me' }],
              pageThroughEventId: 2,
              scanHighWaterMark: 2,
              hasMore: false,
            }
          : { items: [], pageThroughEventId: after, scanHighWaterMark: after, hasMore: false }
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
            items: [{ id: 2, taskId: 1013, value: 'event' }],
            pageThroughEventId: 2,
            scanHighWaterMark: 2,
            hasMore: false,
          }
        : { items: [], pageThroughEventId: after, scanHighWaterMark: after, hasMore: false },
    )
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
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
            items: [{ id: 2, taskId: 1013, value: 'event' }],
            pageThroughEventId: 2,
            scanHighWaterMark: 2,
            hasMore: false,
          }
        : { items: [], pageThroughEventId: after, scanHighWaterMark: after, hasMore: false },
    )
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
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

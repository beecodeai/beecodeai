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
  it('buffers opening pages until the history is fully read, then admits once', async () => {
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 1, taskId: 1013, value: 'first' }],
          readThroughEventId: 1,
          hasMore: true,
        },
      ],
      [
        1,
        {
          items: [{ id: 2, taskId: 1013, value: 'second' }],
          readThroughEventId: 2,
          hasMore: false,
        },
      ],
      [2, { items: [], readThroughEventId: 2, hasMore: false }],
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

  it('pages through a legacy server that reports the final watermark mid-pagination', async () => {
    // 旧 Server 缺陷形态：hasMore 页的 readThroughEventId 声明为任务最终水位（9），
    // 若当游标用会跳过中间页。新 Daemon 始终用本批实际末条翻页，全量拉到没有数据为止。
    const requests: number[] = []
    const admitted: number[][] = []
    const marks: number[] = []
    const pages = new Map([
      [
        0,
        {
          items: [
            { id: 1, taskId: 1013, value: 'a' },
            { id: 2, taskId: 1013, value: 'b' },
          ],
          readThroughEventId: 9,
          hasMore: true,
        },
      ],
      [
        2,
        {
          items: [
            { id: 3, taskId: 1013, value: 'c' },
            { id: 4, taskId: 1013, value: 'd' },
          ],
          readThroughEventId: 9,
          hasMore: true,
        },
      ],
      [4, { items: [{ id: 9, taskId: 1013, value: 'e' }], readThroughEventId: 9, hasMore: false }],
      [9, { items: [], readThroughEventId: 9, hasMore: false }],
    ])
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async (after) => {
        requests.push(after)
        return pages.get(after)!
      },
      admitBatch: async (events, _isCurrent, openingHighWaterMark) => {
        marks.push(openingHighWaterMark)
        admitted.push(events.map((event) => event.id))
      },
    })

    lane.wake()
    await settle(lane)

    expect(requests).toEqual([0, 2, 4, 9])
    expect(admitted).toEqual([[1, 2, 3, 4, 9]])
    expect(marks).toEqual([9])
  })

  it('keeps the opening watermark as the highest read position and exposes it to live rounds', async () => {
    const openingMarks: number[] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 2, taskId: 1013, value: 'history' }],
          readThroughEventId: 2,
          hasMore: false,
        },
      ],
      [
        2,
        {
          items: [{ id: 4, taskId: 1013, value: 'live' }],
          readThroughEventId: 4,
          hasMore: false,
        },
      ],
      [4, { items: [], readThroughEventId: 4, hasMore: false }],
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

    // 首轮拉到没有数据为止（事件 4 在首轮被读到，属于 opening）
    expect(openingMarks).toEqual([4])
  })

  it('retries the opening round from the original cursor after admission failure', async () => {
    const openingMarks: number[] = []
    const cursors: number[] = []
    let firstAttempt = true
    const fetchPage = vi.fn(async (after: number) => {
      cursors.push(after)
      if (after === 0) {
        const items = firstAttempt
          ? [{ id: 2, taskId: 1013, value: 'history' }]
          : [
              { id: 2, taskId: 1013, value: 'history' },
              { id: 4, taskId: 1013, value: 'live-after-failure' },
            ]
        return { items, readThroughEventId: items.at(-1)!.id, hasMore: false }
      }
      return { items: [], readThroughEventId: after, hasMore: false }
    })
    const admitBatch = vi
      .fn()
      .mockImplementationOnce(
        async (_events: Event[], _isCurrent: () => boolean, openingHighWaterMark: number) => {
          openingMarks.push(openingHighWaterMark)
          firstAttempt = false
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

    // 重试整轮：新读到的事件 4 也属于 opening，watermark 取本轮最高已读
    expect(openingMarks).toEqual([2, 4])
    expect(cursors).toEqual([0, 2, 0, 4])
  })

  it('freezes a new opening watermark for a lane reopened after close', async () => {
    const admissions: Array<{ eventId: number; openingHighWaterMark: number }> = []
    const createLane = (pages: number[]) => {
      const fetchPage = vi.fn()
      for (const eventId of pages) {
        fetchPage.mockResolvedValueOnce({
          items: [{ id: eventId, taskId: 1013, value: `event-${eventId}` }],
          readThroughEventId: eventId,
          hasMore: false,
        })
      }
      const finalReadThroughEventId = pages.at(-1)!
      fetchPage.mockResolvedValue({
        items: [],
        readThroughEventId: finalReadThroughEventId,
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

    const firstGeneration = createLane([2])
    firstGeneration.wake()
    await settle(firstGeneration)
    firstGeneration.close()

    const reopenedGeneration = createLane([5, 7])
    reopenedGeneration.wake()
    await settle(reopenedGeneration)
    reopenedGeneration.close()

    expect(admissions).toEqual([
      { eventId: 2, openingHighWaterMark: 2 },
      { eventId: 5, openingHighWaterMark: 7 },
      { eventId: 7, openingHighWaterMark: 7 },
    ])
  })

  it('reads through paginated history using the last item of each page as the cursor', async () => {
    const requests: number[] = []
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 2, taskId: 1013, value: 'a' }],
          readThroughEventId: 2,
          hasMore: true,
        },
      ],
      [
        2,
        {
          items: [{ id: 5, taskId: 1013, value: 'b' }],
          readThroughEventId: 5,
          hasMore: false,
        },
      ],
      [5, { items: [], readThroughEventId: 5, hasMore: false }],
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

    expect(requests).toEqual([0, 2, 5])
    expect(admitted).toEqual([[2, 5]])
    expect(lane.maxUncommittedEventId).toBe(5)
  })

  it('deduplicates overlapping pages against drained but uncommitted admissions', async () => {
    const admitted: number[][] = []
    const pages = new Map([
      [
        0,
        {
          items: [{ id: 4, taskId: 1013, value: 'first' }],
          readThroughEventId: 4,
          hasMore: false,
        },
      ],
      [
        4,
        {
          items: [
            { id: 4, taskId: 1013, value: 'overlap' },
            { id: 6, taskId: 1013, value: 'new' },
          ],
          readThroughEventId: 6,
          hasMore: false,
        },
      ],
      [6, { items: [], readThroughEventId: 6, hasMore: false }],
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

    expect(admitted).toEqual([[4, 6]])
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
        readThroughEventId: 3,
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
      fetchPage: async (after) =>
        after === 0
          ? {
              items: [{ id: 2, taskId: 1013, value: 'event' }],
              readThroughEventId: 2,
              hasMore: false,
            }
          : { items: [], readThroughEventId: after, hasMore: false },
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
        return { items: [], readThroughEventId: 0, hasMore: false }
      })
      .mockResolvedValue({ items: [], readThroughEventId: 0, hasMore: false })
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
      return { items: [], readThroughEventId: 0, hasMore: false }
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
              readThroughEventId: 1,
              hasMore: false,
            }
          : { items: [], readThroughEventId: after, hasMore: false },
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
        readThroughEventId: 5,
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
              readThroughEventId: 2,
              hasMore: false,
            }
          : { items: [], readThroughEventId: after, hasMore: false }
      },
      admitBatch,
      sleep: async () => undefined,
      onError,
    })

    lane.wake()
    await lane.waitForIdle()

    expect(onError).toHaveBeenCalledOnce()
    // 首轮拉到空页确认完成后才 admit；失败后整轮从原 cursor 重试
    expect(cursors).toEqual([0, 2, 0, 2])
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
            readThroughEventId: 2,
            hasMore: false,
          }
        : { items: [], readThroughEventId: after, hasMore: false },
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
            readThroughEventId: 2,
            hasMore: false,
          }
        : { items: [], readThroughEventId: after, hasMore: false },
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

describe('EventCatchUpLane terminal error', () => {
  it('stops retrying and closes the lane when isTerminalError matches', async () => {
    let calls = 0
    const errors: unknown[] = []
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async () => {
        calls += 1
        throw new Error('permission denied')
      },
      admitBatch: vi.fn(),
      isTerminalError: () => true,
      sleep: async () => {
        throw new Error('must not sleep on terminal error')
      },
      onError: (error) => errors.push(error),
    })

    lane.wake()
    await lane.waitForIdle()

    expect(calls).toBe(1)
    expect(errors).toHaveLength(1)

    lane.wake()
    await lane.waitForIdle()
    expect(calls).toBe(1)
  })

  it('keeps bounded retries for non-terminal errors', async () => {
    let now = 0
    let calls = 0
    const delays: number[] = []
    const lane = new EventCatchUpLane<Event>({
      sessionId: 335153,
      taskId: 1013,
      persistedCursor: () => 0,
      fetchPage: async () => {
        calls += 1
        throw new Error('network')
      },
      admitBatch: vi.fn(),
      isTerminalError: () => false,
      now: () => now,
      retryWindowMs: 21_101,
      sleep: async (delay) => {
        delays.push(delay)
        now += delay
      },
    })

    lane.wake()
    await lane.waitForIdle()

    expect(calls).toBe(5)
    expect(delays).toEqual([100, 1_000, 5_000, 15_000])
  })
})

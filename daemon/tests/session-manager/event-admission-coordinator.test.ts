import { describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import { EventAdmissionCoordinator } from '../../src/session-manager/event-admission-coordinator'

function comment(id: number, content: string): TaskEvent {
  return {
    id,
    taskId: 1013,
    type: 'comment',
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: id,
    content,
  }
}

describe('EventAdmissionCoordinator', () => {
  it('filters oversized opening history and carries omission metadata to the queue', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const events = Array.from({ length: 30 }, (_, index) => ({
      ...comment(index + 1, 'x'.repeat(10_000)),
      authorId: 99,
      authorType: 'agent' as const,
      authorTaskId: 8,
    }))
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: events,
              readThroughEventId: 30,
              hasMore: false,
              agentIds: [],
            }
          : {
              items: [],
              readThroughEventId: 30,
              hasMore: false,
              agentIds: [],
            },
      queueForSession: () => queue,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    queue.close()
    const admitted = await queue.drainAll()
    const taskEvents = admitted.filter((item) => item.kind === 'task-event')

    expect(taskEvents.length).toBeLessThan(events.length)
    expect(taskEvents[0]?.kind).toBe('task-event')
    if (taskEvents[0]?.kind !== 'task-event') throw new Error('opening history was not admitted')
    expect(taskEvents[0].openingHistoryOmissions?.length).toBeGreaterThan(0)
    expect(taskEvents.map((item) => item.event.id)).toEqual(
      [...taskEvents].map((item) => item.event.id).sort((a, b) => a - b),
    )
  })

  it('新会话装载预算为 32K：总量在 32K 到 64K 之间也会裁剪', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    // 30 条 × 7KB ≈ 52K tokens（按字节数 ÷ 4）：64K 预算下不裁剪，32K 预算下必须裁剪。
    const events = Array.from({ length: 30 }, (_, index) => ({
      ...comment(index + 1, 'x'.repeat(7_000)),
      authorId: 99,
      authorType: 'agent' as const,
      authorTaskId: 8,
    }))
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => ({
        items: request.afterEventId === 0 ? events : [],
        readThroughEventId: 30,
        hasMore: false,
        agentIds: [],
      }),
      queueForSession: () => queue,
    })

    coordinator.wake({ sessionId: 335154, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335154)
    queue.close()
    const taskEvents = (await queue.drainAll()).filter((item) => item.kind === 'task-event')

    expect(taskEvents.length).toBeLessThan(events.length)
    expect(taskEvents.some((item) => (item.openingHistoryOmissions?.length ?? 0) > 0)).toBe(true)
  })

  it('trims only opening history and admits later live events without omission metadata', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const opening = Array.from({ length: 30 }, (_, index) => ({
      ...comment(index + 1, 'x'.repeat(10_000)),
      authorId: 99,
      authorType: 'agent' as const,
      authorTaskId: 8,
    }))
    const live = {
      ...comment(31, 'y'.repeat(100_000)),
      authorId: 99,
      authorType: 'agent' as const,
      authorTaskId: 8,
    }
    let liveArrived = false
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => {
        if (request.afterEventId === 0)
          return {
            items: opening,
            readThroughEventId: 30,
            hasMore: false,
            agentIds: [],
          }
        if (request.afterEventId === 30) {
          // opening 轮先读到空页（历史到此为止）；live 事件之后才到达
          if (liveArrived)
            return {
              items: [live],
              readThroughEventId: 31,
              hasMore: false,
              agentIds: [],
            }
          liveArrived = true
          return { items: [], readThroughEventId: 30, hasMore: false, agentIds: [] }
        }
        return {
          items: [],
          readThroughEventId: request.afterEventId,
          hasMore: false,
          agentIds: [],
        }
      },
      queueForSession: () => queue,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    queue.close()
    const taskEvents = (await queue.drainAll()).filter((item) => item.kind === 'task-event')
    const liveItem = taskEvents.find((item) => item.event.id === 31)

    expect(taskEvents.filter((item) => item.source === 'history').length).toBeLessThan(
      opening.length,
    )
    expect(liveItem).toMatchObject({ source: 'live', event: { id: 31 } })
    expect(liveItem?.openingHistoryOmissions).toBeUndefined()
    expect(taskEvents.filter((item) => item.openingHistoryOmissions)).toHaveLength(1)
  })

  it('forwards canonical Agent identities from each catch-up page', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const onAgentIdentities = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => ({
        agentIds: [603396],
        agentIdentities: [{ id: 603396, name: 'example' }],
        items: [],
        readThroughEventId: request.afterEventId,
        hasMore: false,
      }),
      queueForSession: () => queue,
      onAgentIdentities,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)

    expect(onAgentIdentities).toHaveBeenCalledWith(335153, [{ id: 603396, name: 'example' }])
  })

  it('forwards referenced Task titles from each catch-up page', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const onTaskIdentities = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => ({
        agentIds: [],
        taskIdentities: [{ id: 1006, title: '被关联的任务' }],
        items: [],
        readThroughEventId: request.afterEventId,
        hasMore: false,
      }),
      queueForSession: () => queue,
      onTaskIdentities,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)

    expect(onTaskIdentities).toHaveBeenCalledWith(335153, [{ id: 1006, title: '被关联的任务' }])
  })

  it('marks events after the opening watermark as live without changing the catch-up path', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    let liveArrived = false
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => {
        if (request.afterEventId === 0)
          return {
            items: [comment(1, 'history')],
            readThroughEventId: 1,
            hasMore: false,
          }
        if (request.afterEventId === 1) {
          if (liveArrived)
            return {
              items: [comment(2, 'live')],
              readThroughEventId: 2,
              hasMore: false,
            }
          liveArrived = true
          return { items: [], readThroughEventId: 1, hasMore: false }
        }
        return {
          items: [],
          readThroughEventId: request.afterEventId,
          hasMore: false,
        }
      },
      queueForSession: () => queue,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    queue.close()
    const items = await queue.drainAll()

    expect(items).toMatchObject([
      { kind: 'task-event', source: 'history', event: { id: 1 } },
      { kind: 'task-event', source: 'live', event: { id: 2 } },
    ])
  })

  it('refreshes delivery context before admitting a newly mentioned resource', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const order: string[] = []
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: [comment(1, '[credential](mention://credential/14)')],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            },
      materializeDeliveryContext: async (_request, events) => {
        expect(events).toMatchObject([{ id: 1 }])
        order.push('context')
      },
      queueForSession: () => queue,
      onAdmitted: () => order.push('admitted'),
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    expect(order).toEqual(['context', 'admitted'])
    queue.close()
    await expect(queue.drainAll()).resolves.toMatchObject([{ event: { id: 1 } }])
  })

  it('does not admit when the Session closes while delivery context refresh is in flight', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    let release!: () => void
    const refreshing = new Promise<void>((resolve) => {
      release = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const onAdmitted = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: [comment(1, 'body')],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            },
      materializeDeliveryContext: async () => {
        markStarted()
        await refreshing
      },
      queueForSession: () => queue,
      onAdmitted,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await started
    const closing = coordinator.close(335153)
    release()
    await closing
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
    expect(onAdmitted).not.toHaveBeenCalled()
  })

  it('does not let an old delivery context refresh completion enter a re-ensured Session queue', async () => {
    const oldQueue = new TurnQueue<QueuedTaskEvent>()
    const newQueue = new TurnQueue<QueuedTaskEvent>()
    let activeQueue = oldQueue
    let release!: () => void
    const blocked = new Promise<void>((resolveBlocked) => {
      release = resolveBlocked
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let refreshes = 0
    let initialFetches = 0
    const onAdmitted = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => {
        if (request.afterEventId !== 0)
          return {
            items: [],
            readThroughEventId: request.afterEventId,
            hasMore: false,
          }
        initialFetches += 1
        const id = initialFetches === 1 ? 1 : 2
        return {
          items: [comment(id, 'body')],
          readThroughEventId: id,
          hasMore: false,
        }
      },
      materializeDeliveryContext: async () => {
        refreshes += 1
        if (refreshes === 1) {
          markStarted()
          await blocked
        }
      },
      queueForSession: () => activeQueue,
      onAdmitted,
    })
    const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
    coordinator.wake(request)
    await started
    const closing = coordinator.close(335153)
    activeQueue = newQueue
    coordinator.wake(request)
    await coordinator.waitForIdle(335153)
    release()
    await closing

    oldQueue.close()
    await expect(oldQueue.drainAll()).resolves.toEqual([])
    newQueue.close()
    await expect(newQueue.drainAll()).resolves.toMatchObject([{ event: { id: 2 } }])
    expect(onAdmitted).toHaveBeenCalledTimes(1)
  })

  it('isolates lanes and cursors across Sessions', async () => {
    const queues = new Map([
      [335153, new TurnQueue<QueuedTaskEvent>()],
      [549306, new TurnQueue<QueuedTaskEvent>()],
    ])
    const cursors = new Map([
      [335153, 0],
      [549306, 10],
    ])
    const requested = new Map<number, number[]>()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: (sessionId) => cursors.get(sessionId) ?? 0,
      fetchPage: async (request) => {
        const seen = requested.get(request.sessionId) ?? []
        seen.push(request.afterEventId)
        requested.set(request.sessionId, seen)
        const id = request.sessionId === 335153 ? 1 : 11
        const event = {
          ...comment(id, 'body'),
          taskId: request.taskId,
        }
        return request.afterEventId < id
          ? {
              items: [event],
              readThroughEventId: id,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            }
      },
      queueForSession: (sessionId) => queues.get(sessionId),
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    coordinator.wake({ sessionId: 549306, taskId: 1014, agentId: 28826 })
    await Promise.all([coordinator.waitForIdle(335153), coordinator.waitForIdle(549306)])

    expect(coordinator.laneCount).toBe(2)
    expect(requested.get(335153)).toEqual([0, 1])
    expect(requested.get(549306)).toEqual([10, 11])
    for (const [sessionId, queue] of queues) {
      await coordinator.close(sessionId)
      queue.close()
      const items = await queue.drainAll()
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ kind: 'task-event' })
    }
  })

  it('keeps one lane per Session and closes it before late admission', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async () => {
        await blocked
        return {
          items: [comment(1, 'late')],
          readThroughEventId: 1,
          hasMore: false,
        }
      },
      queueForSession: () => queue,
    })
    const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
    coordinator.wake(request)
    coordinator.wake(request)
    expect(coordinator.laneCount).toBe(1)
    const closed = coordinator.close(335153)
    release()
    await closed
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
  })
})

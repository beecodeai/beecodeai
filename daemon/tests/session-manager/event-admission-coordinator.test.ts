import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { formatTaskEvent } from '../../src/services/event-formatter'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import { EventAdmissionCoordinator } from '../../src/session-manager/event-admission-coordinator'

const dirs: string[] = []
afterEach(async () =>
  Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))),
)

function comment(id: number, content: string): TaskEvent {
  return {
    id,
    taskId: 1013,
    type: 'comment',
    authorId: null,
    authorType: 'human',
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
      materialize: async () => [],
      uploadsRoot: () => '/cache/uploads',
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
      materialize: async () => [],
      uploadsRoot: () => '/cache/uploads',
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
      materialize: async () => [],
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      queueForSession: () => queue,
      onAgentIdentities,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)

    expect(onAgentIdentities).toHaveBeenCalledWith(335153, [{ id: 603396, name: 'example' }])
  })

  it('materializeAttachmentPaths 复用与 admission 同一套附件物化与路径校验', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-shared-'))
    dirs.push(root)
    const materialize = vi.fn(async (_taskId: number, refs: string[]) => [
      { ref: refs[0], path: join(root, '1013', 'uploads', '20260813', 'a.txt') },
    ])
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async () => ({
        items: [],
        readThroughEventId: 0,
        hasMore: false,
        agentIds: [],
      }),
      materialize,
      uploadsRoot: (taskId) => join(root, String(taskId), 'uploads'),
      queueForSession: () => undefined,
    })

    const paths = await coordinator.materializeAttachmentPaths(
      1013,
      [comment(1, '[a](mention://attachment/20260813/a.txt)')],
      new AbortController().signal,
    )

    expect(materialize).toHaveBeenCalledWith(
      1013,
      ['mention://attachment/20260813/a.txt'],
      expect.any(AbortSignal),
    )
    expect(paths).toEqual({
      'mention://attachment/20260813/a.txt': {
        path: join(root, '1013', 'uploads', '20260813', 'a.txt'),
      },
    })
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
      materialize: async () => [],
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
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

  it('extracts AST attachment refs, materializes the whole page, then atomically admits it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-'))
    dirs.push(root)
    const queue = new TurnQueue<QueuedTaskEvent>()
    const order: string[] = []
    const materialize = vi.fn(async (_taskId: number, refs: string[], _signal: AbortSignal) => {
      order.push('materialize')
      expect(refs).toEqual(['mention://attachment/20260813/a.txt'])
      return [
        {
          ref: refs[0],
          path: join(root, String(1013), 'uploads', '20260813', 'a.txt'),
        },
      ]
    })
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: [
                comment(
                  1,
                  '[a](mention://attachment/20260813/a.txt) `mention://attachment/ignored`',
                ),
              ],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            },
      materialize,
      uploadsRoot: (taskId) => join(root, String(taskId), 'uploads'),
      queueForSession: () => queue,
      onAdmitted: () => order.push('admitted'),
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    expect(order).toEqual(['materialize', 'admitted'])
    expect(materialize).toHaveBeenCalledWith(
      1013,
      ['mention://attachment/20260813/a.txt'],
      expect.any(AbortSignal),
    )
    queue.close()
    const admitted = await queue.drainAll()
    expect(admitted).toMatchObject([
      {
        kind: 'task-event',
        source: 'history',
        event: { id: 1 },
        attachmentPaths: {
          'mention://attachment/20260813/a.txt': {
            path: join(root, String(1013), 'uploads', '20260813', 'a.txt'),
          },
        },
      },
    ])
    const first = admitted[0]
    expect(first?.kind).toBe('task-event')
    if (first?.kind !== 'task-event') throw new Error('Task event was not admitted')
    expect(formatTaskEvent(first.event, 603396, false, first.attachmentPaths)).toContain(
      'uploads/20260813/a.txt',
    )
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
      materialize: async () => {
        order.push('attachments')
        return []
      },
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      queueForSession: () => queue,
      onAdmitted: () => order.push('admitted'),
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    expect(order).toEqual(['context', 'attachments', 'admitted'])
    queue.close()
    await expect(queue.drainAll()).resolves.toMatchObject([{ event: { id: 1 } }])
  })

  it('admits the page with an attachment failure result', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const cursors: number[] = []
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => {
        cursors.push(request.afterEventId)
        return request.afterEventId === 0
          ? {
              items: [comment(1, '[a](mention://attachment/date/a)')],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            }
      },
      materialize: vi.fn(async () => [
        { ref: 'mention://attachment/date/a', error: '不存在，可能已被移除' },
      ]),
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      queueForSession: () => queue,
    })
    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await coordinator.waitForIdle(335153)
    expect(cursors).toEqual([0, 1])
    coordinator.close(335153)
    queue.close()
    await expect(queue.drainAll()).resolves.toMatchObject([
      {
        event: { id: 1 },
        attachmentPaths: {
          'mention://attachment/date/a': { error: '不存在，可能已被移除' },
        },
      },
    ])
  })

  it('does not admit when the Session closes while materialization is in flight', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    let release!: () => void
    const materializing = new Promise<void>((resolve) => {
      release = resolve
    })
    const onAdmitted = vi.fn()
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: [comment(1, '[a](mention://attachment/date/a)')],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            },
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      materialize: async () => {
        await materializing
        return [{ ref: 'mention://attachment/date/a', path: '/cache/s1/uploads/date/a' }]
      },
      queueForSession: () => queue,
      onAdmitted,
    })
    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await vi.waitFor(() => expect(coordinator.laneCount).toBe(1))
    const closing = coordinator.close(335153)
    release()
    await closing
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
    expect(onAdmitted).not.toHaveBeenCalled()
  })

  it('passes lane cancellation into active attachment materialization', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    let started!: () => void
    const materializing = new Promise<void>((resolve) => {
      started = resolve
    })
    let receivedSignal: AbortSignal | undefined
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              items: [comment(1, '[a](mention://attachment/date/a)')],
              readThroughEventId: 1,
              hasMore: false,
            }
          : {
              items: [],
              readThroughEventId: request.afterEventId,
              hasMore: false,
            },
      uploadsRoot: (taskId) => `/cache/tasks/${taskId}/uploads`,
      materialize: async (_taskId, _refs, signal) => {
        receivedSignal = signal
        started()
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        return []
      },
      queueForSession: () => queue,
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await materializing
    await coordinator.close(335153)

    expect(receivedSignal?.aborted).toBe(true)
    queue.close()
  })

  it('fails closed when materializer mapping is missing, extra, escaped, or cross-Task', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-provenance-'))
    dirs.push(root)
    const invalidResults = [
      [],
      [
        {
          ref: 'mention://attachment/date/a',
          path: join(root, String(1013), 'uploads', 'date', 'a'),
        },
        {
          ref: 'mention://attachment/date/extra',
          path: join(root, String(335153), 'uploads', 'date', 'extra'),
        },
      ],
      [
        {
          ref: 'mention://attachment/date/a',
          path: join(root, String(1013), 'uploads', 'date', 'a'),
        },
        {
          ref: 'mention://attachment/date/a',
          path: join(root, String(1013), 'uploads', 'date', 'a'),
        },
      ],
      [{ ref: 'mention://attachment/date/a', path: join(root, 'outside', 'a') }],
      [
        {
          ref: 'mention://attachment/date/a',
          path: join(root, String(1014), 'uploads', 'date', 'a'),
        },
      ],
      [
        {
          ref: 'mention://attachment/date/a',
          path: join(root, String(1013), 'uploads', 'date', '..', 'a'),
        },
      ],
    ]

    for (const result of invalidResults) {
      const queue = new TurnQueue<QueuedTaskEvent>()
      const coordinator = new EventAdmissionCoordinator({
        persistedCursor: () => 0,
        fetchPage: async (request) =>
          request.afterEventId === 0
            ? {
                items: [comment(1, '[a](mention://attachment/date/a)')],
                readThroughEventId: 1,
                hasMore: false,
              }
            : {
                items: [],
                readThroughEventId: request.afterEventId,
                hasMore: false,
              },
        uploadsRoot: (taskId) => join(root, String(taskId), 'uploads'),
        materialize: async () => result,
        queueForSession: () => queue,
        sleep: async () => new Promise(() => undefined),
      })
      coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
      await vi.waitFor(() => expect(coordinator.error(335153)).toBeInstanceOf(Error))
      void coordinator.close(335153)
      queue.close()
      await expect(queue.drainAll()).resolves.toEqual([])
    }
  })

  it('does not let an old materialization completion enter a re-ensured Session queue', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-generation-'))
    dirs.push(root)
    const oldQueue = new TurnQueue<QueuedTaskEvent>()
    const newQueue = new TurnQueue<QueuedTaskEvent>()
    let activeQueue = oldQueue
    let release!: () => void
    const blocked = new Promise<void>((resolveBlocked) => {
      release = resolveBlocked
    })
    let materializations = 0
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
          items: [comment(id, '[a](mention://attachment/date/a)')],
          readThroughEventId: id,
          hasMore: false,
        }
      },
      uploadsRoot: (taskId) => join(root, String(taskId), 'uploads'),
      materialize: async (taskId, refs) => {
        materializations += 1
        if (materializations === 1) await blocked
        return [{ ref: refs[0], path: resolve(root, String(taskId), 'uploads', 'date', 'a') }]
      },
      queueForSession: () => activeQueue,
      onAdmitted,
    })
    const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
    coordinator.wake(request)
    await vi.waitFor(() => expect(materializations).toBe(1))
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

  it('isolates lanes, cursors, queues, and attachment mappings across Sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-multi-session-'))
    dirs.push(root)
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
          ...comment(id, '[shared](mention://attachment/date/shared.txt)'),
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
      materialize: async (taskId, refs) => [
        {
          ref: refs[0],
          path: resolve(root, String(taskId), 'uploads', 'date', 'shared.txt'),
        },
      ],
      uploadsRoot: (taskId) => join(root, String(taskId), 'uploads'),
      queueForSession: (sessionId) => queues.get(sessionId),
    })

    coordinator.wake({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    coordinator.wake({ sessionId: 549306, taskId: 1014, agentId: 28826 })
    await Promise.all([coordinator.waitForIdle(335153), coordinator.waitForIdle(549306)])

    expect(coordinator.laneCount).toBe(2)
    expect(requested.get(335153)).toEqual([0, 1])
    expect(requested.get(549306)).toEqual([10, 11])
    for (const [sessionId, queue] of queues) {
      const taskId = sessionId === 335153 ? 1013 : 1014
      await coordinator.close(sessionId)
      queue.close()
      const items = await queue.drainAll()
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        kind: 'task-event',
        attachmentPaths: {
          'mention://attachment/date/shared.txt': {
            path: resolve(root, String(taskId), 'uploads', 'date', 'shared.txt'),
          },
        },
      })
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
      materialize: async () => [],
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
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

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import { EventAdmissionCoordinator } from '../../src/session-manager/event-admission-coordinator'

const dirs: string[] = []
afterEach(async () =>
  Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))),
)

function comment(id: number, content: string): TaskEvent {
  return {
    id,
    task_id: 't1',
    type: 'comment',
    author_id: null,
    author_type: 'human',
    author_task_id: null,
    created_at: id,
    content,
  }
}

describe('EventAdmissionCoordinator', () => {
  it('extracts AST attachment refs, materializes the whole page, then atomically admits it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-'))
    dirs.push(root)
    const queue = new TurnQueue<QueuedTaskEvent>()
    const order: string[] = []
    const materialize = vi.fn(async (_sessionId: string, refs: string[]) => {
      order.push('materialize')
      expect(refs).toEqual(['attachment://20260813/a.txt'])
      return [{ ref: refs[0], path: join(root, 's1', 'uploads', '20260813', 'a.txt') }]
    })
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) =>
        request.afterEventId === 0
          ? {
              events: [comment(1, '[a](attachment://20260813/a.txt) `attachment://ignored`')],
              read_through_event_id: 1,
              has_more: false,
            }
          : { events: [], read_through_event_id: request.afterEventId, has_more: false },
      materialize,
      uploadsRoot: (sessionId) => join(root, sessionId, 'uploads'),
      queueForSession: () => queue,
      onAdmitted: () => order.push('admitted'),
    })

    coordinator.wake({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await coordinator.waitForIdle('s1')
    expect(order).toEqual(['materialize', 'admitted'])
    queue.close()
    await expect(queue.drainAll()).resolves.toMatchObject([
      { kind: 'task-event', source: 'history', event: { id: 1 } },
    ])
  })

  it('admits nothing and retries the same page when any attachment fails', async () => {
    const queue = new TurnQueue<QueuedTaskEvent>()
    const cursors: number[] = []
    const coordinator = new EventAdmissionCoordinator({
      persistedCursor: () => 0,
      fetchPage: async (request) => {
        cursors.push(request.afterEventId)
        return {
          events: [comment(1, '[a](attachment://date/a)')],
          read_through_event_id: 1,
          has_more: false,
        }
      },
      materialize: vi.fn().mockRejectedValue(new Error('attachment 404')),
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      queueForSession: () => queue,
      sleep: async () => new Promise(() => undefined),
    })
    coordinator.wake({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await vi.waitFor(() => expect(coordinator.error('s1')).toBeInstanceOf(Error))
    expect(cursors).toEqual([0])
    coordinator.close('s1')
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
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
              events: [comment(1, '[a](attachment://date/a)')],
              read_through_event_id: 1,
              has_more: false,
            }
          : { events: [], read_through_event_id: request.afterEventId, has_more: false },
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      materialize: async () => {
        await materializing
        return [{ ref: 'attachment://date/a', path: '/cache/s1/uploads/date/a' }]
      },
      queueForSession: () => queue,
      onAdmitted,
    })
    coordinator.wake({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await vi.waitFor(() => expect(coordinator.laneCount).toBe(1))
    const closing = coordinator.close('s1')
    release()
    await closing
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
    expect(onAdmitted).not.toHaveBeenCalled()
  })

  it('fails closed when materializer mapping is missing, extra, escaped, or cross-Session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'event-admission-provenance-'))
    dirs.push(root)
    const invalidResults = [
      [],
      [
        { ref: 'attachment://date/a', path: join(root, 's1', 'uploads', 'date', 'a') },
        { ref: 'attachment://date/extra', path: join(root, 's1', 'uploads', 'date', 'extra') },
      ],
      [
        { ref: 'attachment://date/a', path: join(root, 's1', 'uploads', 'date', 'a') },
        { ref: 'attachment://date/a', path: join(root, 's1', 'uploads', 'date', 'a') },
      ],
      [{ ref: 'attachment://date/a', path: join(root, 'outside', 'a') }],
      [{ ref: 'attachment://date/a', path: join(root, 's2', 'uploads', 'date', 'a') }],
      [{ ref: 'attachment://date/a', path: join(root, 's1', 'uploads', 'date', '..', 'a') }],
    ]

    for (const result of invalidResults) {
      const queue = new TurnQueue<QueuedTaskEvent>()
      const coordinator = new EventAdmissionCoordinator({
        persistedCursor: () => 0,
        fetchPage: async () => ({
          events: [comment(1, '[a](attachment://date/a)')],
          read_through_event_id: 1,
          has_more: false,
        }),
        uploadsRoot: (sessionId) => join(root, sessionId, 'uploads'),
        materialize: async () => result,
        queueForSession: () => queue,
        sleep: async () => new Promise(() => undefined),
      })
      coordinator.wake({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
      await vi.waitFor(() => expect(coordinator.error('s1')).toBeInstanceOf(Error))
      void coordinator.close('s1')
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
          return { events: [], read_through_event_id: request.afterEventId, has_more: false }
        initialFetches += 1
        const id = initialFetches === 1 ? 1 : 2
        return {
          events: [comment(id, '[a](attachment://date/a)')],
          read_through_event_id: id,
          has_more: false,
        }
      },
      uploadsRoot: (sessionId) => join(root, sessionId, 'uploads'),
      materialize: async (_sessionId, refs) => {
        materializations += 1
        if (materializations === 1) await blocked
        return [{ ref: refs[0], path: resolve(root, 's1', 'uploads', 'date', 'a') }]
      },
      queueForSession: () => activeQueue,
      onAdmitted,
    })
    const request = { session_id: 's1', task_id: 't1', agent_id: 'a1' }
    coordinator.wake(request)
    await vi.waitFor(() => expect(materializations).toBe(1))
    const closing = coordinator.close('s1')
    activeQueue = newQueue
    coordinator.wake(request)
    await coordinator.waitForIdle('s1')
    release()
    await closing

    oldQueue.close()
    await expect(oldQueue.drainAll()).resolves.toEqual([])
    newQueue.close()
    await expect(newQueue.drainAll()).resolves.toMatchObject([{ event: { id: 2 } }])
    expect(onAdmitted).toHaveBeenCalledTimes(1)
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
        return { events: [comment(1, 'late')], read_through_event_id: 1, has_more: false }
      },
      materialize: async () => [],
      uploadsRoot: (sessionId) => `/cache/${sessionId}/uploads`,
      queueForSession: () => queue,
    })
    const request = { session_id: 's1', task_id: 't1', agent_id: 'a1' }
    coordinator.wake(request)
    coordinator.wake(request)
    expect(coordinator.laneCount).toBe(1)
    const closed = coordinator.close('s1')
    release()
    await closed
    queue.close()
    await expect(queue.drainAll()).resolves.toEqual([])
  })
})

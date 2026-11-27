import { describe, expect, it } from 'vitest'
import type { TaskCleanupMarker } from '../../src/services/task-cleanup-queue'
import { TaskSweep } from '../../src/services/task-sweep'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function permissionDenied(): Error {
  return Object.assign(new Error('权限不足'), {
    data: {
      reasonCode: 'permission-denied',
      reasonMessage: '删除失败：目录内有 root 属主残留（权限不足）',
    },
  })
}

/** Server 判定结果；多数用例只关心任务根集合。 */
function judged(taskIds: number[], sessionStoreTaskIds: number[] = []) {
  return { cleanableTaskIds: taskIds, cleanableSessionStoreTaskIds: sessionStoreTaskIds }
}

function fakeQueue(initial: TaskCleanupMarker[] = []) {
  const markers = new Map<number, TaskCleanupMarker>(
    initial.map((marker) => [marker.taskId, marker]),
  )
  return {
    markers,
    list: async () => [...markers.values()],
    enqueue: async (taskId: number, now: number) => {
      if (!markers.has(taskId)) markers.set(taskId, { taskId, enqueuedAt: now, attemptedAt: now })
    },
    remove: async (taskId: number) => {
      markers.delete(taskId)
    },
  }
}

describe('TaskSweep', () => {
  it('deletes only the ids the Server explicitly allows', async () => {
    const cleaned: number[] = []
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1, 2, 3],
      requestCandidates: async () => judged([2]),
      cleanupTask: async (id) => {
        cleaned.push(id)
      },
      taskCleanups: fakeQueue(),
    })
    sweep.start()
    await sleep(70)
    await sweep.stop(5)
    expect(cleaned).toContain(2)
    expect(cleaned).not.toContain(1)
    expect(cleaned).not.toContain(3)
  })

  it('is fail-closed: a failed candidate request deletes nothing but keeps running', async () => {
    const cleaned: number[] = []
    let requests = 0
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1, 2],
      requestCandidates: async () => {
        requests += 1
        throw new Error('server offline')
      },
      cleanupTask: async (id) => {
        cleaned.push(id)
      },
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(80)
    await sweep.stop(5)
    expect(cleaned).toEqual([])
    expect(requests).toBeGreaterThan(1)
  })

  it('start() is idempotent while a round is running (no overlapping chains)', async () => {
    let concurrentList = 0
    let maxConcurrentList = 0
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 5,
      roundTimeoutMs: 400,
      listTaskIds: async () => {
        concurrentList += 1
        maxConcurrentList = Math.max(maxConcurrentList, concurrentList)
        await sleep(30)
        concurrentList -= 1
        return []
      },
      requestCandidates: async () => judged([]),
      cleanupTask: async () => undefined,
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(5) // 第一轮 listTaskIds 正在进行
    sweep.start() // 重连时的重复 start()
    await sleep(80)
    await sweep.stop(5)
    expect(maxConcurrentList).toBe(1)
  })

  it('keeps running after a cleanup hangs and never double-deletes the same id', async () => {
    const cleaned: number[] = []
    let requests = 0
    const release: Array<() => void> = []
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 10,
      roundTimeoutMs: 60,
      listTaskIds: async () => [1, 2],
      requestCandidates: async (ids) => {
        requests += 1
        return judged(ids)
      },
      cleanupTask: (id) => {
        cleaned.push(id)
        return new Promise<void>((resolve) => release.push(resolve))
      },
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(120)
    await sweep.stop(5)
    expect(requests).toBeGreaterThan(1)
    expect(cleaned.filter((id) => id === 1)).toHaveLength(1)
    expect(cleaned.filter((id) => id === 2)).toHaveLength(1)
    for (const resolve of release) resolve()
    await sleep(0)
  })

  it('enqueues a cleanup marker only for permission-denied failures', async () => {
    const queue = fakeQueue()
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1, 2],
      requestCandidates: async () => judged([1, 2]),
      cleanupTask: async (id) => {
        if (id === 1) throw permissionDenied()
        throw new Error('busy')
      },
      taskCleanups: queue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(60)
    await sweep.stop(5)
    expect(queue.markers.has(1)).toBe(true)
    expect(queue.markers.has(2)).toBe(false)
  })

  it('skips a candidate that already has a cleanup marker', async () => {
    const cleaned: number[] = []
    const queue = fakeQueue([{ taskId: 9, enqueuedAt: 1, attemptedAt: 1 }])
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [9],
      requestCandidates: async () => judged([9]),
      cleanupTask: async (id) => {
        cleaned.push(id)
      },
      taskCleanups: queue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(60)
    await sweep.stop(5)
    expect(cleaned).toEqual([])
    expect(queue.markers.has(9)).toBe(true)
  })

  it('clears an orphan marker on a successful round without counting cleaned', async () => {
    const queue = fakeQueue([{ taskId: 9, enqueuedAt: 1, attemptedAt: 1 }])
    let ids: number[] = [9]
    const logs: Record<string, unknown>[] = []
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => ids,
      requestCandidates: async () => judged(ids),
      cleanupTask: async () => undefined,
      taskCleanups: queue,
      logger: (event) => logs.push(event),
    })
    sweep.start()
    await sleep(30)
    ids = [] // 目录被外部删掉
    await sleep(70)
    await sweep.stop(5)
    expect(queue.markers.has(9)).toBe(false)
    expect(logs.some((event) => event.phase === 'round' && event.cleaned === 1)).toBe(false)
  })

  it('fails closed: a failed candidate request does not clear a non-candidate marker', async () => {
    const queue = fakeQueue([{ taskId: 9, enqueuedAt: 1, attemptedAt: 1 }])
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [9],
      requestCandidates: async () => {
        throw new Error('server offline')
      },
      cleanupTask: async () => undefined,
      taskCleanups: queue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(80)
    await sweep.stop(5)
    expect(queue.markers.has(9)).toBe(true)
  })

  it('clears a non-candidate marker after a successful candidate request', async () => {
    const queue = fakeQueue([{ taskId: 9, enqueuedAt: 1, attemptedAt: 1 }])
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [9],
      requestCandidates: async () => judged([]),
      cleanupTask: async () => undefined,
      taskCleanups: queue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(60)
    await sweep.stop(5)
    expect(queue.markers.has(9)).toBe(false)
  })

  it('reports a blocked cleanup when a candidate keeps failing past the grace window', async () => {
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [7],
      requestCandidates: async () => judged([7]),
      cleanupTask: async () => {
        throw permissionDenied()
      },
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(120)
    const status = sweep.getStatus()
    await sweep.stop(5)
    expect(status).toMatchObject({
      status: 'blocked',
      pendingCount: 1,
      reasonCode: 'permission-denied',
    })
    expect(status.oldestPendingAgeMs).toBeGreaterThanOrEqual(60)
  })

  it('clears a failure once the candidate disappears (directory removed externally)', async () => {
    let candidates = [7]
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => candidates,
      requestCandidates: async () => judged(candidates),
      cleanupTask: async () => {
        throw permissionDenied()
      },
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(80)
    expect(sweep.getStatus().pendingCount).toBeGreaterThan(0)
    candidates = []
    await sleep(80)
    const status = sweep.getStatus()
    await sweep.stop(5)
    expect(status).toMatchObject({ status: 'ok', pendingCount: 0, reasonCode: null })
  })

  it('marks cleanup unavailable after two consecutive failed candidate requests', async () => {
    let requests = 0
    const sweep = new TaskSweep({
      listSessionStoreCandidateIds: async () => [],
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1],
      requestCandidates: async () => {
        requests += 1
        throw new Error('server offline')
      },
      cleanupTask: async () => undefined,
      taskCleanups: fakeQueue(),
      logger: () => undefined,
    })
    sweep.start()
    await sleep(80)
    const status = sweep.getStatus()
    await sweep.stop(5)
    expect(requests).toBeGreaterThanOrEqual(2)
    expect(status).toMatchObject({ status: 'unavailable', reasonCode: 'server-unreachable' })
  })
})

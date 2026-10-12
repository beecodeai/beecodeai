import { describe, expect, it } from 'vitest'
import { TaskSweep } from '../../src/services/task-sweep'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('TaskSweep', () => {
  it('deletes only the ids the Server explicitly allows', async () => {
    const cleaned: number[] = []
    const sweep = new TaskSweep({
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1, 2, 3],
      requestCandidates: async () => [2],
      cleanupTask: async (id) => {
        cleaned.push(id)
      },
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
      requestCandidates: async () => [],
      cleanupTask: async () => undefined,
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
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 10,
      roundTimeoutMs: 60,
      listTaskIds: async () => [1, 2],
      requestCandidates: async (ids) => {
        requests += 1
        return ids
      },
      cleanupTask: (id) => {
        cleaned.push(id)
        return new Promise<void>((resolve) => release.push(resolve))
      },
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

  it('reports a blocked cleanup when a candidate keeps failing past the grace window', async () => {
    const sweep = new TaskSweep({
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [7],
      requestCandidates: async () => [7],
      cleanupTask: async () => {
        throw Object.assign(new Error('权限不足'), {
          data: {
            reasonCode: 'permission-denied',
            reasonMessage: '删除失败：目录内有 root 属主残留（权限不足）',
          },
        })
      },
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
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => candidates,
      requestCandidates: async () => candidates,
      cleanupTask: async () => {
        throw new Error('still failing')
      },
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

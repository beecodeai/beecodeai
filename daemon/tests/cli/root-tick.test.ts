import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runRootTick } from '../../src/cli/root-tick'
import {
  enqueueTaskCleanup,
  listTaskCleanups,
  taskCleanupMarkerPath,
} from '../../src/services/task-cleanup-queue'

describe('runRootTick', () => {
  const roots: string[] = []
  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'root-tick-'))
    roots.push(root)
    return root
  }
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it('refuses to run without root', async () => {
    await expect(runRootTick('/tmp/none', { getEuid: () => 1000 })).rejects.toThrow(/root/)
  })

  it('fails closed when the platform cannot report euid', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'geteuid')
    Object.defineProperty(process, 'geteuid', { value: undefined, configurable: true })
    try {
      await expect(runRootTick('/tmp/none')).rejects.toThrow(/must run as root/)
    } finally {
      if (descriptor) Object.defineProperty(process, 'geteuid', descriptor)
    }
  })

  it('cleans task dirs in attempt order and leaves markers for the daemon to reconcile', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 1, 1000)
    await enqueueTaskCleanup(root, 2, 1000)
    await utimes(taskCleanupMarkerPath(root, 1), new Date(3000), new Date(3000))
    await utimes(taskCleanupMarkerPath(root, 2), new Date(2000), new Date(2000))
    const order: number[] = []
    const report = await runRootTick(root, {
      getEuid: () => 0,
      setDataRoot: () => undefined,
      now: () => 9000,
      cleanupTask: async (taskId) => {
        order.push(taskId)
        return { status: 'cleaned' }
      },
      logger: () => undefined,
    })
    expect(order).toEqual([2, 1]) // mtime 更早的先处理
    expect(report).toMatchObject({ scanned: 2, cleaned: 2, failed: 0 })
    // 标记保留：由 daemon 的下一轮 sweep 对账清除并计 cleaned+1。
    expect((await listTaskCleanups(root)).map((marker) => marker.taskId).sort()).toEqual([1, 2])
  })

  it('keeps a failed marker but still rotates its mtime', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 1, 1000)
    await utimes(taskCleanupMarkerPath(root, 1), new Date(2000), new Date(2000))
    const report = await runRootTick(root, {
      getEuid: () => 0,
      setDataRoot: () => undefined,
      now: () => 9000,
      cleanupTask: async () => {
        throw new Error('still root-owned')
      },
      logger: () => undefined,
    })
    expect(report).toMatchObject({ scanned: 1, cleaned: 0, failed: 1 })
    const [marker] = await listTaskCleanups(root)
    expect(marker.taskId).toBe(1)
    expect(marker.enqueuedAt).toBe(1000)
    expect(Math.round(marker.attemptedAt)).toBe(9000)
  })
})

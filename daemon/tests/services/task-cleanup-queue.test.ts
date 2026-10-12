import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  enqueueTaskCleanup,
  listTaskCleanups,
  markTaskCleanupAttempted,
  reconcileTaskCleanups,
  removeTaskCleanup,
  taskCleanupDir,
} from '../../src/services/task-cleanup-queue'

describe('task cleanup queue', () => {
  const roots: string[] = []
  async function tempRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'tcq-'))
    roots.push(root)
    return root
  }
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it('enqueues once and keeps the first enqueue time', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 7, 1000)
    await enqueueTaskCleanup(root, 7, 2000)
    const markers = await listTaskCleanups(root)
    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({ taskId: 7, enqueuedAt: 1000 })
  })

  it('reads enqueue time from content and attempt time from mtime', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 7, 1000)
    await markTaskCleanupAttempted(root, 7, 5000)
    const [marker] = await listTaskCleanups(root)
    expect(marker.enqueuedAt).toBe(1000)
    expect(Math.round(marker.attemptedAt)).toBe(5000)
  })

  it('removes a marker idempotently', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 7, 1000)
    await removeTaskCleanup(root, 7)
    await removeTaskCleanup(root, 7)
    expect(await listTaskCleanups(root)).toEqual([])
  })

  it('ignores non-numeric entries', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 7, 1000)
    await writeFile(join(taskCleanupDir(root), 'junk'), 'x')
    expect((await listTaskCleanups(root)).map((marker) => marker.taskId)).toEqual([7])
  })

  it('reconciles: dir gone clears unconditionally, non-candidate only when confirmed', async () => {
    const root = await tempRoot()
    await enqueueTaskCleanup(root, 1, 1000) // 目录已不存在
    await enqueueTaskCleanup(root, 2, 1000) // 目录在但已非候选
    const notConfirmed = await reconcileTaskCleanups(
      root,
      await listTaskCleanups(root),
      new Set([2]),
      new Set([2]),
      false,
    )
    expect(notConfirmed.cleanedTaskIds).toEqual([1])
    expect((await listTaskCleanups(root)).map((marker) => marker.taskId)).toEqual([2])
    const confirmed = await reconcileTaskCleanups(
      root,
      await listTaskCleanups(root),
      new Set([2]),
      new Set(),
      true,
    )
    expect(confirmed.cleanedTaskIds).toEqual([])
    expect(await listTaskCleanups(root)).toEqual([])
  })
})

import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupSessionStoreDir,
  listSessionStoreCandidateIds,
  SESSION_STORE_RETENTION_MS,
  TaskSweep,
} from '../../src/services/task-sweep'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'task-sweep-session-stores-'))
  vi.stubEnv('BEECODEAI_DIR', dir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

async function writeStore(taskId: number, mtime: Date, sessionId = 100) {
  const storeDir = join(dir, 'session-stores', String(taskId))
  await mkdir(storeDir, { recursive: true })
  const file = join(storeDir, `${sessionId}.sqlite`)
  await writeFile(file, '')
  await utimes(file, mtime, mtime)
}

const emptyQueue = {
  list: async () => [],
  enqueue: async () => undefined,
  remove: async () => undefined,
}

describe('session store prefilter', () => {
  it('keeps only stores whose task root is gone and whose last write is older than the retention', async () => {
    const now = Date.now()
    const stale = new Date(now - SESSION_STORE_RETENTION_MS - 60_000)
    // 1：任务根还在（任务可能还开着），不参与会话清理。
    await mkdir(join(dir, 'tasks', '1'), { recursive: true })
    await writeStore(1, stale)
    // 2：根已删 + 静默满一年 → 候选。
    await writeStore(2, stale)
    // 3：根已删但最近写过 → 不是候选。
    await writeStore(3, new Date(now - 1000))
    // 4：空目录（没有消息可留）也算候选。
    await mkdir(join(dir, 'session-stores', '4'), { recursive: true })
    // 非数字目录跳过。
    await mkdir(join(dir, 'session-stores', 'tmp'), { recursive: true })

    await expect(listSessionStoreCandidateIds(now)).resolves.toEqual([2, 4])
  })

  it('deletes a task store directory idempotently', async () => {
    await writeStore(7, new Date())
    await cleanupSessionStoreDir(7)
    await expect(cleanupSessionStoreDir(7)).resolves.toBeUndefined()
  })
})

describe('TaskSweep session store cleanup', () => {
  it('sends merged ids in one request and deletes only Server-allowed local candidates', async () => {
    const requested: number[][] = []
    const deleted: number[] = []
    const sweep = new TaskSweep({
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1],
      listSessionStoreCandidateIds: async () => [10, 11],
      requestCandidates: async (ids) => {
        requested.push(ids)
        // 12 不是本地粗筛出来的候选：即使 Server 返回也不能删。
        return { cleanableTaskIds: [], cleanableSessionStoreTaskIds: [10, 12] }
      },
      cleanupTask: async () => undefined,
      cleanupSessionStore: async (id) => {
        deleted.push(id)
      },
      taskCleanups: emptyQueue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(60)
    await sweep.stop(5)
    expect(requested.some((ids) => ids.includes(1) && ids.includes(10) && ids.includes(11))).toBe(
      true,
    )
    expect(deleted).toContain(10)
    expect(deleted).not.toContain(11)
    expect(deleted).not.toContain(12)
  })

  it('keeps cleaning task roots even when the local session-store prefilter fails', async () => {
    const cleaned: number[] = []
    const sweep = new TaskSweep({
      intervalMs: 20,
      firstDelayMs: 0,
      itemTimeoutMs: 50,
      roundTimeoutMs: 200,
      listTaskIds: async () => [1],
      listSessionStoreCandidateIds: async () => {
        throw new Error('readdir failed')
      },
      requestCandidates: async () => ({ cleanableTaskIds: [1], cleanableSessionStoreTaskIds: [] }),
      cleanupTask: async (id) => {
        cleaned.push(id)
      },
      taskCleanups: emptyQueue,
      logger: () => undefined,
    })
    sweep.start()
    await sleep(60)
    await sweep.stop(5)
    expect(cleaned).toContain(1)
  })
})

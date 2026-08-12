/**
 * task-data-cleaner 单元测试
 *
 * 覆盖：
 * - safeTaskDataDir：非法/越界 id 拒绝；合法 id 返回 tasks 根下路径
 * - runOnce：删除已过期 closed task 的数据目录，保留未过期/open 任务，TTL<=0 时禁用
 *
 * 固定 BEECODEAI_ENV='dev' → getBeecodeaiDir 落在项目本地 data/（gitignore，确定性隔离）；
 * BEECODEAI_DB_PATH 指向临时库。FS 操作只落在唯一 repo 前缀的 task 目录，删完清理。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('safeTaskDataDir', () => {
  let prevEnv: string | undefined

  beforeEach(() => {
    vi.resetModules()
    prevEnv = process.env.BEECODEAI_ENV
    process.env.BEECODEAI_ENV = 'dev'
  })

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.BEECODEAI_ENV
    else process.env.BEECODEAI_ENV = prevEnv
  })

  it('合法 taskId 返回 tasks 根下的目录', async () => {
    const { safeTaskDataDir } = await import('../../src/services/task-data-cleaner.js')
    const { tasksRoot, taskRoot } = await import('../../src/services/task-paths.js')
    expect(safeTaskDataDir('repo_1')).toBe(taskRoot('repo_1'))
    expect(safeTaskDataDir('repo_1').startsWith(`${tasksRoot()}/`)).toBe(true)
  })

  it('非法 taskId（含分隔符 / . / ..）抛错', async () => {
    const { safeTaskDataDir } = await import('../../src/services/task-data-cleaner.js')
    for (const id of ['', '.', '..', 'a/b', '../evil', 'foo/..']) {
      expect(() => safeTaskDataDir(id)).toThrow()
    }
  })
})

describe('runOnce', () => {
  let tmpDir: string
  let prevDbPath: string | undefined
  let prevTtl: string | undefined
  let prevEnv: string | undefined
  const createdDirs: string[] = []

  beforeEach(() => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-cleaner-'))
    prevDbPath = process.env[DB_PATH_ENV]
    prevTtl = process.env.BEECODEAI_TASK_DATA_TTL_MS
    prevEnv = process.env.BEECODEAI_ENV
    process.env.BEECODEAI_ENV = 'dev'
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
  })

  afterEach(async () => {
    const dbModule = await import('../../src/db/database.js')
    dbModule.closeDatabase()
    if (prevDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevDbPath
    if (prevTtl === undefined) delete process.env.BEECODEAI_TASK_DATA_TTL_MS
    else process.env.BEECODEAI_TASK_DATA_TTL_MS = prevTtl
    if (prevEnv === undefined) delete process.env.BEECODEAI_ENV
    else process.env.BEECODEAI_ENV = prevEnv
    for (const d of createdDirs) rmSync(d, { recursive: true, force: true })
    createdDirs.length = 0
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /** 在 tasks 根下建一个带占位文件的 task 数据目录，登记待清理 */
  async function seedTaskDir(taskId: string): Promise<string> {
    const { taskRoot } = await import('../../src/services/task-paths.js')
    const dir = taskRoot(taskId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'marker.txt'), 'x')
    createdDirs.push(dir)
    return dir
  }

  it('删除已过期 closed task 目录，保留未过期与 open 任务目录', async () => {
    process.env.BEECODEAI_TASK_DATA_TTL_MS = '1000'
    const dbModule = await import('../../src/db/database.js')
    const { closeTask, createTask } = await import('../../src/db/tasks.js')
    const { eq } = await import('drizzle-orm')
    const schema = await import('../../src/db/schema.js')
    const { runOnce } = await import('../../src/services/task-data-cleaner.js')
    const db = dbModule.getDatabase()

    // 唯一 repo 前缀避免与并行测试撞目录名
    const repo = `cln${process.pid}`
    const expired = createTask(db, { repo_id: repo, title: 'expired' })
    const fresh = createTask(db, { repo_id: repo, title: 'fresh' })
    const open = createTask(db, { repo_id: repo, title: 'open' })
    closeTask(db, expired.id)
    closeTask(db, fresh.id)
    const now = 10_000
    // now-ttl=9000 为 cutoff：expired closed_at=5000<=9000 过期；fresh=9500>9000 未过期
    db.update(schema.tasks).set({ closedAt: 5_000 }).where(eq(schema.tasks.id, expired.id)).run()
    db.update(schema.tasks).set({ closedAt: 9_500 }).where(eq(schema.tasks.id, fresh.id)).run()

    const dExpired = await seedTaskDir(expired.id)
    const dFresh = await seedTaskDir(fresh.id)
    const dOpen = await seedTaskDir(open.id)

    await runOnce(now)

    expect(existsSync(dExpired)).toBe(false)
    expect(existsSync(dFresh)).toBe(true)
    expect(existsSync(dOpen)).toBe(true)
  })

  it('TTL<=0 时禁用清理，不删除任何目录', async () => {
    process.env.BEECODEAI_TASK_DATA_TTL_MS = '0'
    const dbModule = await import('../../src/db/database.js')
    const { closeTask, createTask } = await import('../../src/db/tasks.js')
    const { eq } = await import('drizzle-orm')
    const schema = await import('../../src/db/schema.js')
    const { runOnce } = await import('../../src/services/task-data-cleaner.js')
    const db = dbModule.getDatabase()

    const repo = `cln0${process.pid}`
    const t = createTask(db, { repo_id: repo, title: 'expired' })
    closeTask(db, t.id)
    db.update(schema.tasks).set({ closedAt: 1 }).where(eq(schema.tasks.id, t.id)).run()

    const dir = await seedTaskDir(t.id)
    await runOnce(Number.MAX_SAFE_INTEGER)

    expect(existsSync(dir)).toBe(true)
  })
})

describe('enabled Btrfs cleanup', () => {
  const featureFlag = 'BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED'
  let previousFeatureFlag: string | undefined

  beforeEach(() => {
    vi.resetModules()
    previousFeatureFlag = process.env[featureFlag]
    process.env.BEECODEAI_ENV = 'dev'
    process.env[featureFlag] = 'true'
  })

  afterEach(() => {
    vi.doUnmock('node:fs/promises')
    vi.doUnmock('../../src/services/task-subvolume.js')
    if (previousFeatureFlag === undefined) delete process.env[featureFlag]
    else process.env[featureFlag] = previousFeatureFlag
  })

  it('does not recursively remove an enabled subvolume after successful delete and sync', async () => {
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteTaskStorage = vi.fn().mockResolvedValue({
      kind: 'subvolume',
      subvolumeId: 123,
      committed: true,
      synced: true,
      elapsedMs: 10,
    })
    vi.doMock('node:fs/promises', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs/promises')>()),
      rm,
    }))
    vi.doMock('../../src/services/task-subvolume.js', () => ({ deleteTaskStorage }))

    const { deleteTaskData } = await import('../../src/services/task-data-cleaner.js')
    await deleteTaskData('repo_1')

    expect(deleteTaskStorage).toHaveBeenCalledWith('repo_1')
    expect(rm).not.toHaveBeenCalled()
  })

  it('uses explicit recursive cleanup only for an enabled legacy directory', async () => {
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteTaskStorage = vi.fn().mockResolvedValue({
      kind: 'legacy',
      elapsedMs: 10,
    })
    vi.doMock('node:fs/promises', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs/promises')>()),
      rm,
    }))
    vi.doMock('../../src/services/task-subvolume.js', () => ({ deleteTaskStorage }))

    const { deleteTaskData } = await import('../../src/services/task-data-cleaner.js')
    const { taskRoot } = await import('../../src/services/task-paths.js')
    await deleteTaskData('repo_1')

    expect(deleteTaskStorage).toHaveBeenCalledWith('repo_1')
    expect(rm).toHaveBeenCalledWith(taskRoot('repo_1'), { recursive: true, force: true })
  })

  it('records recovery sync when an earlier deletion already removed the task root', async () => {
    const rm = vi.fn().mockResolvedValue(undefined)
    const deleteTaskStorage = vi.fn().mockResolvedValue({
      kind: 'missing',
      synced: true,
      elapsedMs: 10,
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.doMock('node:fs/promises', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs/promises')>()),
      rm,
    }))
    vi.doMock('../../src/services/task-subvolume.js', () => ({ deleteTaskStorage }))

    const { deleteTaskData } = await import('../../src/services/task-data-cleaner.js')
    await deleteTaskData('repo_1')

    expect(rm).not.toHaveBeenCalled()
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
      operation: 'recovery-sync',
      storage: 'missing',
      synced: true,
    })
    log.mockRestore()
  })
})

describe('Btrfs cleanup batching', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.doUnmock('../../src/db/database.js')
    vi.doUnmock('../../src/db/tasks.js')
    vi.doUnmock('../../src/env-config.js')
    vi.doUnmock('../../src/services/task-subvolume.js')
    vi.restoreAllMocks()
  })

  it('runs at most one global recovery sync for multiple missing task roots', async () => {
    const deleteTaskStorage = vi.fn().mockResolvedValue({
      kind: 'missing',
      synced: false,
      elapsedMs: 1,
    })
    const syncTaskStorageDeletions = vi.fn().mockResolvedValue(undefined)
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: () => ({}) }))
    vi.doMock('../../src/db/tasks.js', () => ({
      listExpiredClosedTasks: () => [{ id: 'repo_1' }, { id: 'repo_2' }],
    }))
    vi.doMock('../../src/env-config.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../src/env-config.js')>()),
      getTaskDataTtlMs: () => 1_000,
      isTaskBtrfsSubvolumesEnabled: () => true,
    }))
    vi.doMock('../../src/services/task-subvolume.js', () => ({
      deleteTaskStorage,
      syncTaskStorageDeletions,
    }))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const { runOnce } = await import('../../src/services/task-data-cleaner.js')
    await runOnce(10_000)

    expect(deleteTaskStorage).toHaveBeenNthCalledWith(1, 'repo_1', { sync: false })
    expect(deleteTaskStorage).toHaveBeenNthCalledWith(2, 'repo_2', { sync: false })
    expect(syncTaskStorageDeletions).toHaveBeenCalledOnce()
    expect(syncTaskStorageDeletions).toHaveBeenCalledWith()
  })

  it('batches known subvolume ids into one targeted sync', async () => {
    const deleteTaskStorage = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'subvolume',
        subvolumeId: 11,
        committed: true,
        synced: false,
        elapsedMs: 1,
      })
      .mockResolvedValueOnce({
        kind: 'subvolume',
        subvolumeId: 22,
        committed: true,
        synced: false,
        elapsedMs: 1,
      })
    const syncTaskStorageDeletions = vi.fn().mockResolvedValue(undefined)
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: () => ({}) }))
    vi.doMock('../../src/db/tasks.js', () => ({
      listExpiredClosedTasks: () => [{ id: 'repo_1' }, { id: 'repo_2' }],
    }))
    vi.doMock('../../src/env-config.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../src/env-config.js')>()),
      getTaskDataTtlMs: () => 1_000,
      isTaskBtrfsSubvolumesEnabled: () => true,
    }))
    vi.doMock('../../src/services/task-subvolume.js', () => ({
      deleteTaskStorage,
      syncTaskStorageDeletions,
    }))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const { runOnce } = await import('../../src/services/task-data-cleaner.js')
    await runOnce(10_000)

    expect(syncTaskStorageDeletions).toHaveBeenCalledOnce()
    expect(syncTaskStorageDeletions).toHaveBeenCalledWith([11, 22])
  })
})

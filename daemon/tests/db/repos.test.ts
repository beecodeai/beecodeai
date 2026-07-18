/**
 * repos.ts 单元测试 — credential_ids 字段往返
 *
 * 验证 repo 关联凭据以 JSON 数组存储，并在读取时解析回数组。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('repos credential_ids', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let reposModule: typeof import('../../src/db/repos.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-repos-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = tmpDbPath
    dbModule = await import('../../src/db/database.js')
    reposModule = await import('../../src/db/repos.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('createRepo 持久化 credential_ids 并解析回数组', () => {
    const db = dbModule.getDatabase()
    const repo = reposModule.createRepo(db, { id: 'r1', credential_ids: ['ds1', 'ds2'] })
    expect(repo.credential_ids).toEqual(['ds1', 'ds2'])
    const got = reposModule.getRepo(db, 'r1')
    expect(got?.credential_ids).toEqual(['ds1', 'ds2'])
  })

  it('updateRepo 更新 credential_ids', () => {
    const db = dbModule.getDatabase()
    reposModule.createRepo(db, { id: 'r1', credential_ids: ['ds1'] })
    const updated = reposModule.updateRepo(db, 'r1', { credential_ids: ['ds2', 'ds3'] })
    expect(updated?.credential_ids).toEqual(['ds2', 'ds3'])
    expect(reposModule.getRepo(db, 'r1')?.credential_ids).toEqual(['ds2', 'ds3'])
  })

  it('缺省 credential_ids 为空数组', () => {
    const db = dbModule.getDatabase()
    const repo = reposModule.createRepo(db, { id: 'r2' })
    expect(repo.credential_ids).toEqual([])
  })

  it('非法 JSON 回退为空数组（读取健壮性）', () => {
    const db = dbModule.getDatabase()
    reposModule.createRepo(db, { id: 'r3', credential_ids: [] })
    // 直接写入非法原始串，模拟历史脏数据
    db.run("UPDATE repos SET credential_ids = 'not-json' WHERE id = 'r3'")
    expect(reposModule.getRepo(db, 'r3')?.credential_ids).toEqual([])
  })
})

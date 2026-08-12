/**
 * credentials.ts 单元测试
 *
 * 覆盖：listCredentials, getCredential, createCredential, updateCredential, deleteCredential
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('credentials CRUD', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let dsModule: typeof import('../../src/db/credentials.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-ds-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = tmpDbPath
    dbModule = await import('../../src/db/database.js')
    dsModule = await import('../../src/db/credentials.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('空库：listCredentials 返回空数组', () => {
    const db = dbModule.getDatabase()
    expect(dsModule.listCredentials(db)).toEqual([])
  })

  it('createCredential 创建新记录', () => {
    const db = dbModule.getDatabase()
    const row = dsModule.createCredential(db, {
      id: 'prod-db',
      name: '生产数据库',
      description: 'MES 生产系统',
      instructions: '只读，大表必须 LIMIT',
      env_text: 'PGHOST=192.0.2.10\nPGPASSWORD=abc123',
    })

    expect(row.id).toBe('prod-db')
    expect(row.name).toBe('生产数据库')
    expect(row.description).toBe('MES 生产系统')
    expect(row.instructions).toBe('只读，大表必须 LIMIT')
    expect(row.env_text).toBe('PGHOST=192.0.2.10\nPGPASSWORD=abc123')
    expect(row.created_at).toBeGreaterThan(0)
    expect(row.updated_at).toBeGreaterThan(0)
  })

  it('getCredential 获取已存在记录', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, { id: 'prod-db' })
    const row = dsModule.getCredential(db, 'prod-db')
    expect(row).toBeDefined()
    expect(row!.id).toBe('prod-db')
  })

  it('getCredential 不存在的记录返回 undefined', () => {
    const db = dbModule.getDatabase()
    expect(dsModule.getCredential(db, 'nonexistent')).toBeUndefined()
  })

  it('listCredentials 返回多条记录', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, { id: 'first' })
    dsModule.createCredential(db, { id: 'second' })
    const list = dsModule.listCredentials(db)
    expect(list).toHaveLength(2)
    const ids = list.map((r) => r.id).sort()
    expect(ids).toEqual(['first', 'second'])
  })

  it('updateCredential 更新字段', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, { id: 'prod-db', name: '旧名称' })
    const updated = dsModule.updateCredential(db, 'prod-db', { name: '新名称' })
    expect(updated!.name).toBe('新名称')
  })

  it('updateCredential 不存在的记录返回 undefined', () => {
    const db = dbModule.getDatabase()
    expect(dsModule.updateCredential(db, 'nonexistent', { name: 'x' })).toBeUndefined()
  })

  it('deleteCredential 删除记录', () => {
    const db = dbModule.getDatabase()
    dsModule.createCredential(db, { id: 'prod-db' })
    expect(dsModule.deleteCredential(db, 'prod-db')).toBe(true)
    expect(dsModule.getCredential(db, 'prod-db')).toBeUndefined()
  })

  it('deleteCredential 不存在的记录返回 false', () => {
    const db = dbModule.getDatabase()
    expect(dsModule.deleteCredential(db, 'nonexistent')).toBe(false)
  })
})

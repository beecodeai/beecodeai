/**
 * model-providers.ts 单元测试
 *
 * 覆盖：listModelProviders, getModelProvider, upsertModelProvider, deleteModelProvider
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('model-providers CRUD', () => {
  let tmpDir: string
  let tmpDbPath: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let mpModule: typeof import('../../src/db/model-providers.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-mp-'))
    tmpDbPath = join(tmpDir, 'test.db')
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = tmpDbPath
    dbModule = await import('../../src/db/database.js')
    mpModule = await import('../../src/db/model-providers.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('空库：listModelProviders 返回空数组', () => {
    const db = dbModule.getDatabase()
    expect(mpModule.listModelProviders(db)).toEqual([])
  })

  it('upsertModelProvider 插入新记录', () => {
    const db = dbModule.getDatabase()
    const env = { ANTHROPIC_BASE_URL: 'https://api.example.com', ANTHROPIC_MODEL: 'test-model' }
    const row = mpModule.upsertModelProvider(db, 'test-provider', env)

    expect(row.id).toBe('test-provider')
    expect(row.env).toEqual(env)
    expect(row.created_at).toBeGreaterThan(0)
    expect(row.updated_at).toBeGreaterThan(0)
  })

  it('upsertModelProvider 更新已有记录', async () => {
    const db = dbModule.getDatabase()
    mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'old-model' })

    // 等待 2ms 确保 updated_at > created_at（SQLite 秒级精度在 CI 可能不够）
    await new Promise((r) => setTimeout(r, 2))

    const updated = mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'new-model' })
    expect(updated.env).toEqual({ ANTHROPIC_MODEL: 'new-model' })
    expect(updated.created_at).toBeLessThan(updated.updated_at)
  })

  it('listModelProviders 按 order 排序：有值排前，null 排后，同 order 按 ID 排序', () => {
    const db = dbModule.getDatabase()
    mpModule.upsertModelProvider(db, 'c-provider', { ANTHROPIC_MODEL: 'm-c' })
    mpModule.upsertModelProvider(db, 'a-provider', { ANTHROPIC_MODEL: 'm-a' }, 1)
    mpModule.upsertModelProvider(db, 'b-provider', { ANTHROPIC_MODEL: 'm-b' }, 1)
    mpModule.upsertModelProvider(db, 'd-provider', { ANTHROPIC_MODEL: 'm-d' }, 3)

    const list = mpModule.listModelProviders(db)
    expect(list.map((r) => r.id)).toEqual(['a-provider', 'b-provider', 'd-provider', 'c-provider'])
  })

  it('getModelProvider 返回指定记录', () => {
    const db = dbModule.getDatabase()
    mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'm1' })

    const row = mpModule.getModelProvider(db, 'p1')
    expect(row).toBeDefined()
    expect(row!.id).toBe('p1')
    expect(row!.env).toEqual({ ANTHROPIC_MODEL: 'm1' })
  })

  it('getModelProvider 不存在返回 undefined', () => {
    const db = dbModule.getDatabase()
    expect(mpModule.getModelProvider(db, 'nonexistent')).toBeUndefined()
  })

  it('deleteModelProvider 删除记录', () => {
    const db = dbModule.getDatabase()
    mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'm1' })

    const deleted = mpModule.deleteModelProvider(db, 'p1')
    expect(deleted).toBe(true)
    expect(mpModule.getModelProvider(db, 'p1')).toBeUndefined()
  })

  it('deleteModelProvider 不存在返回 false', () => {
    const db = dbModule.getDatabase()
    expect(mpModule.deleteModelProvider(db, 'nonexistent')).toBe(false)
  })

  it('upsertModelProvider 保留 created_at 不变', () => {
    const db = dbModule.getDatabase()
    const first = mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'm1' })
    // small delay to ensure updated_at differs
    const second = mpModule.upsertModelProvider(db, 'p1', { ANTHROPIC_MODEL: 'm2' })

    expect(second.created_at).toBe(first.created_at)
    expect(second.updated_at).toBeGreaterThanOrEqual(first.updated_at)
  })

  it('env 存储为 JSON 字符串，读取时解析为对象', () => {
    const db = dbModule.getDatabase()
    const env = {
      ANTHROPIC_AUTH_TOKEN: 'sk-secret',
      ANTHROPIC_BASE_URL: 'https://api.example.com',
      ANTHROPIC_MODEL: 'model-a',
      ANTHROPIC_SMALL_FAST_MODEL: 'model-b',
    }
    mpModule.upsertModelProvider(db, 'p1', env)

    const row = mpModule.getModelProvider(db, 'p1')
    expect(row!.env).toEqual(env)
  })

  // ─── env value 首尾空格防御（sanitizeEnv）───
  it('createModelProvider 清洗 env value 首尾空格', () => {
    const db = dbModule.getDatabase()
    const env = {
      OPENAI_BASE_URL: '  https://api.xiaomimimo.com/v1  ',
      OPENAI_API_KEY: ' tp-key-xxx ',
      OPENAI_MODEL: ' mimo-v2.5-pro ',
    }
    const row = mpModule.createModelProvider(db, 'trim-p', env)
    expect(row.env.OPENAI_BASE_URL).toBe('https://api.xiaomimimo.com/v1')
    expect(row.env.OPENAI_API_KEY).toBe('tp-key-xxx')
    expect(row.env.OPENAI_MODEL).toBe('mimo-v2.5-pro')
    const fetched = mpModule.getModelProvider(db, 'trim-p')
    expect(fetched!.env.OPENAI_BASE_URL).toBe('https://api.xiaomimimo.com/v1')
  })

  it('upsertModelProvider 清洗 env value（插入与更新）', () => {
    const db = dbModule.getDatabase()
    const r1 = mpModule.upsertModelProvider(db, 'p1', { OPENAI_BASE_URL: ' https://a.com ' })
    expect(r1.env.OPENAI_BASE_URL).toBe('https://a.com')
    const r2 = mpModule.upsertModelProvider(db, 'p1', { OPENAI_API_KEY: ' sk-new ' })
    expect(r2.env.OPENAI_API_KEY).toBe('sk-new')
  })

  it('updateModelProvider 清洗 env value 首尾空格', () => {
    const db = dbModule.getDatabase()
    mpModule.upsertModelProvider(db, 'p1', { OPENAI_MODEL: 'm1' })
    const updated = mpModule.updateModelProvider(db, 'p1', { OPENAI_BASE_URL: ' https://b.com ' })
    expect(updated!.env.OPENAI_BASE_URL).toBe('https://b.com')
  })
})

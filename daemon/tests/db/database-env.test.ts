/**
 * resolveDbPath 环境隔离测试（Secure by Default）
 *
 * 覆盖：dev / prod / v4 / v5 / v6 + 大小写 + 防呆守卫前缀匹配
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('resolveDbPath 环境隔离', () => {
  let prevDbPath: string | undefined
  let prevEnv: string | undefined
  let prevDir: string | undefined

  beforeEach(() => {
    vi.resetModules()
    prevDbPath = process.env[DB_PATH_ENV]
    prevEnv = process.env.BEECODEAI_ENV
    // 本用例验证按 ENV 推导的路径；显式数据目录覆盖会屏蔽 ENV，先摘掉再还原。
    prevDir = process.env.BEECODEAI_DIR
    delete process.env.BEECODEAI_DIR
  })

  afterEach(() => {
    if (prevDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevDbPath
    if (prevEnv === undefined) delete process.env.BEECODEAI_ENV
    else process.env.BEECODEAI_ENV = prevEnv
    if (prevDir === undefined) delete process.env.BEECODEAI_DIR
    else process.env.BEECODEAI_DIR = prevDir
  })

  async function callResolveDbPath() {
    const mod = await import('../../src/db/database.js')
    return mod.resolveDbPath()
  }

  // ─── 显式 DB_PATH 最高优先级 ─────────────────────────────────

  it('BEECODEAI_DB_PATH 显式 → 最高优先级，ENV 不影响', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-db-'))
    const customPath = join(tmpDir, 'custom.db')
    process.env[DB_PATH_ENV] = customPath
    process.env.BEECODEAI_ENV = 'v4'

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(customPath)

    rmSync(tmpDir, { recursive: true, force: true })
  })

  // ─── dev 环境（安全默认 + 项目本地） ─────────────────────────

  it('无 ENV（默认 dev） → workdir-local data 目录', async () => {
    delete process.env[DB_PATH_ENV]
    delete process.env.BEECODEAI_ENV

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('/data/beecodeai-dev.db')
  })

  it('ENV=dev → workdir-local data 目录', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'dev'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('/data/beecodeai-dev.db')
  })

  // ─── v4 / v5 / v6 环境 ────────────────────────────────────────────

  it('ENV=v4 → ~/.beecodeai-v4/beecodeai-v4.db', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'v4'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain(join(homedir(), '.beecodeai-v4'))
    expect(result.dbPath).toContain('beecodeai-v4.db')
  })

  it('ENV=v5 → ~/.beecodeai-v5/beecodeai-v5.db', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'v5'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain(join(homedir(), '.beecodeai-v5'))
    expect(result.dbPath).toContain('beecodeai-v5.db')
  })

  it('ENV=v6 → ~/.beecodeai-v6/beecodeai-v6.db', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'v6'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain(join(homedir(), '.beecodeai-v6'))
    expect(result.dbPath).toContain('beecodeai-v6.db')
  })

  // ─── prod 是普通代号（同样带后缀） ─────────────────────────────

  it('ENV=prod → ~/.beecodeai-prod/beecodeai-prod.db', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'prod'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain(join(homedir(), '.beecodeai-prod'))
    expect(result.dbPath).toContain('beecodeai-prod.db')
  })

  // ─── 大小写不敏感 ─────────────────────────────────────────────

  it('ENV=V4（大写） → 等同 v4', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'V4'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('beecodeai-v4.db')
  })

  // ─── 防呆守卫（前缀匹配） ───────────────────────────────────

  it('防呆守卫：dev + DB_PATH 指向 ~/.beecodeai-v4 → 拒绝', async () => {
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    process.env.BEECODEAI_ENV = 'dev'
    process.env[DB_PATH_ENV] = join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')

    await expect(callResolveDbPath()).rejects.toThrow('process.exit called')
    exitMock.mockRestore()
  })

  it('防呆守卫：dev + DB_PATH 指向 ~/.beecodeai-v5 → 拒绝', async () => {
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    process.env.BEECODEAI_ENV = 'dev'
    process.env[DB_PATH_ENV] = join(homedir(), '.beecodeai-v5', 'x.db')

    await expect(callResolveDbPath()).rejects.toThrow('process.exit called')
    exitMock.mockRestore()
  })

  it('防呆守卫：dev + DB_PATH 指向 ~/.beecodeai（prod 路径） → 拒绝', async () => {
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    process.env.BEECODEAI_ENV = 'dev'
    process.env[DB_PATH_ENV] = join(homedir(), '.beecodeai', 'beecodeai.db')

    await expect(callResolveDbPath()).rejects.toThrow('process.exit called')
    exitMock.mockRestore()
  })

  it('防呆守卫：dev + 非生产路径 → 放行', async () => {
    process.env.BEECODEAI_ENV = 'dev'
    const tmpDir = mkdtempSync(join(tmpdir(), 'safe-'))
    const safePath = join(tmpDir, 'any.db')
    process.env[DB_PATH_ENV] = safePath

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(safePath)

    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('防呆守卫：v4 + DB_PATH 指向 prod 路径 → 放行（非 dev 不拦）', async () => {
    process.env.BEECODEAI_ENV = 'v4'
    process.env[DB_PATH_ENV] = join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('beecodeai-v4.db')
  })
})

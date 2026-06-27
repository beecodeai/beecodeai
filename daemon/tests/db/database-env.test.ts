/**
 * resolveDbPath 环境隔离测试（Secure by Default）
 *
 * resolveDbPath 是纯函数（从 process.env 读入），可直接单元测试验证所有 env 组合。
 * 无需 mock homedir —— 路径中包含 homedir() 的部分用 expect.stringContaining 匹配。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'
const PROD_DEFAULT_DB = join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')

describe('resolveDbPath 环境隔离', () => {
  let prevDbPath: string | undefined
  let prevEnv: string | undefined

  beforeEach(() => {
    vi.resetModules()
    prevDbPath = process.env[DB_PATH_ENV]
    prevEnv = process.env.BEECODEAI_ENV
  })

  afterEach(() => {
    if (prevDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevDbPath
    if (prevEnv === undefined) delete process.env.BEECODEAI_ENV
    else process.env.BEECODEAI_ENV = prevEnv
  })

  // Helper: import fresh module and call resolveDbPath
  async function callResolveDbPath() {
    const mod = await import('../../src/db/database.js')
    return mod.resolveDbPath()
  }

  it('1. BEECODEAI_DB_PATH 显式 → 最高优先级，ENV 不影响', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-db-'))
    const customPath = join(tmpDir, 'custom.db')
    process.env[DB_PATH_ENV] = customPath
    process.env.BEECODEAI_ENV = 'prod' // 即使设 prod，显式路径也优先

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(customPath)

    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('2. 无 ENV（默认 dev） → workdir-local data 目录', async () => {
    delete process.env[DB_PATH_ENV]
    delete process.env.BEECODEAI_ENV

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('/data/beecodeai-dev.db')
    // 确认不是 home 全局生产路径（~/.beecodeai-v4/beecodeai-v4.db）
    expect(result.dbPath).not.toContain('/.beecodeai-v4/beecodeai-v4.db')
  })

  it('3. ENV=dev → workdir-local data 目录', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'dev'

    const result = await callResolveDbPath()
    expect(result.dbPath).toContain('/data/beecodeai-dev.db')
  })

  it('4. ENV=prod → ~/.beecodeai-v4/beecodeai-v4.db', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'prod'

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(PROD_DEFAULT_DB)
  })

  it('5. ENV=PROD（大写） → 大小写不敏感，走生产库', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'PROD'

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(PROD_DEFAULT_DB)
  })

  it('6. ENV=staging（未知值） → 安全侧倾斜，走 workdir-local', async () => {
    delete process.env[DB_PATH_ENV]
    process.env.BEECODEAI_ENV = 'staging'

    const result = await callResolveDbPath()
    // 非 prod 值一律走 dev 路径
    expect(result.dbPath).toContain('/data/beecodeai-dev.db')
  })

  it('7. 防呆守卫：ENV=dev + DB_PATH=生产路径 → 拒绝', async () => {
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    process.env.BEECODEAI_ENV = 'dev'
    process.env[DB_PATH_ENV] = PROD_DEFAULT_DB

    await expect(callResolveDbPath()).rejects.toThrow('process.exit called')

    exitMock.mockRestore()
  })

  it('8. 防呆守卫：ENV=prod + DB_PATH=生产路径 → 允许', async () => {
    process.env.BEECODEAI_ENV = 'prod'
    process.env[DB_PATH_ENV] = PROD_DEFAULT_DB

    const result = await callResolveDbPath()
    expect(result.dbPath).toBe(PROD_DEFAULT_DB)
  })

  it('9. 防呆守卫：无 ENV（默认 dev）+ DB_PATH=生产路径 → 拒绝', async () => {
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    delete process.env.BEECODEAI_ENV
    process.env[DB_PATH_ENV] = PROD_DEFAULT_DB

    await expect(callResolveDbPath()).rejects.toThrow('process.exit called')

    exitMock.mockRestore()
  })

  it('10. ENV=prod + 无 DB_PATH → join dev，dev 库路径正确', async () => {
    // 验证 dev 路径确实是项目内的 data/ 目录
    delete process.env[DB_PATH_ENV]
    delete process.env.BEECODEAI_ENV

    const result = await callResolveDbPath()
    expect(result.dataDir).toBeTruthy()
    expect(result.dbPath.endsWith('beecodeai-dev.db')).toBe(true)
  })
})

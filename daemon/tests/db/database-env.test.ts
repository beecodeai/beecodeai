/**
 * database.ts 环境隔离测试（Secure by Default）
 *
 * 覆盖：
 * - BEECODEAI_DB_PATH 显式指定优先于 ENV
 * - 防呆守卫：非 prod 环境显式指向生产默认路径时拒绝启动
 * - dev 库创建在项目 data/ 目录下（workdir-local 隔离）
 *
 * 注意：不 mock homedir（ESM 下 Node.js built-in 不支持 vi.spyOn）。
 * 防呆守卫通过 mock process.exit 验证。
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('database env-based path resolution', () => {
  let tmpDir: string
  let prevDbPath: string | undefined
  let prevEnv: string | undefined

  beforeEach(() => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-db-env-'))
    prevDbPath = process.env[DB_PATH_ENV]
    prevEnv = process.env.BEECODEAI_ENV
  })

  afterEach(() => {
    if (prevDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevDbPath
    if (prevEnv === undefined) delete process.env.BEECODEAI_ENV
    else process.env.BEECODEAI_ENV = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('BEECODEAI_DB_PATH 显式指定优先于 ENV', async () => {
    const tempDb = join(tmpDir, 'custom.db')
    delete process.env.BEECODEAI_ENV
    process.env[DB_PATH_ENV] = tempDb

    const mod = await import('../../src/db/database.js')
    mod.getDatabase()
    mod.closeDatabase()

    expect(existsSync(tempDb)).toBe(true)
  })

  it('防呆守卫：非 prod 环境显式指向生产库默认路径 → 拒绝启动', async () => {
    // mock process.exit 避免测试进程真退出
    const exitMock = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called')
    }) as never)

    process.env.BEECODEAI_ENV = 'dev'
    // PROD_DEFAULT_DB = join(homedir(), '.beecodeai', 'beecodeai.db')
    process.env[DB_PATH_ENV] = join(homedir(), '.beecodeai', 'beecodeai.db')

    const mod = await import('../../src/db/database.js')
    // guard 在 getDatabase() → createConnection() → resolveDbPath() 中触发
    expect(() => mod.getDatabase()).toThrow('process.exit called')

    exitMock.mockRestore()
  })

  it('dev 库创建在项目 data/ 目录下（workdir-local）', async () => {
    // 不设 BEECODEAI_DB_PATH，依赖默认 dev 路径
    delete process.env[DB_PATH_ENV]
    delete process.env.BEECODEAI_ENV // 默认 dev

    const mod = await import('../../src/db/database.js')
    mod.getDatabase()
    mod.closeDatabase()

    // dev 库应在 <daemon>/data/beecodeai-dev.db
    const devDbPath = join(import.meta.dirname, '../../data', 'beecodeai-dev.db')
    expect(existsSync(devDbPath)).toBe(true)

    // 清理测试创建的 dev 库
    const dataDir = join(import.meta.dirname, '../../data')
    const files = ['beecodeai-dev.db', 'beecodeai-dev.db-wal', 'beecodeai-dev.db-shm']
    for (const f of files) {
      const p = join(dataDir, f)
      try {
        rmSync(p, { force: true })
      } catch {
        /* ignore */
      }
    }
  })
})

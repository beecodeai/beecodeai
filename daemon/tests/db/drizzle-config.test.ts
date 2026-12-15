/**
 * DB 路径一致性：drizzle-kit 配置与 daemon 必须指向同一个库文件。
 *
 * 断言的是**实际导出的** `dbCredentials.url`，不是两个调用同一函数的测试接口；
 * 这样直接复现「工具打开 A 库、接入器打开 B 库」的漂移。
 *
 * 用 Bun 加载：daemon 的 DB 工具已统一到 Bun（`bun --bun drizzle-kit`），
 * 不再为 Node 的 shebang 维护第二条加载路径。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const originalEnv = process.env.BEECODEAI_ENV
const originalDir = process.env.BEECODEAI_DIR
const tempDirs: string[] = []

afterEach(() => {
  if (originalEnv === undefined) delete process.env.BEECODEAI_ENV
  else process.env.BEECODEAI_ENV = originalEnv
  if (originalDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = originalDir
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * 读 drizzle-kit 真正消费的默认导出里的 `dbCredentials.url`，而不是另加一个命名导出：
 * 命名导出可以和默认导出不一致，测它证明不了工具指向哪个库。
 */
async function loadPaths(): Promise<{ drizzleUrl: string; daemonDbPath: string }> {
  vi.resetModules()
  const config = await import('../../drizzle.config')
  const database = await import('../../src/db/database')
  return {
    drizzleUrl: (config.default as { dbCredentials: { url: string } }).dbCredentials.url,
    daemonDbPath: database.resolveDbPath().dbPath,
  }
}

describe('drizzle 配置与 daemon 的 DB 路径一致', () => {
  it('默认（dev）', async () => {
    delete process.env.BEECODEAI_ENV
    delete process.env.BEECODEAI_DIR
    const { drizzleUrl, daemonDbPath } = await loadPaths()
    expect(drizzleUrl).toBe(daemonDbPath)
    expect(drizzleUrl.endsWith('/data/beecodeai-dev.db')).toBe(true)
  })

  it('部署代号', async () => {
    process.env.BEECODEAI_ENV = 'acceptance'
    delete process.env.BEECODEAI_DIR
    const { drizzleUrl, daemonDbPath } = await loadPaths()
    expect(drizzleUrl).toBe(daemonDbPath)
    expect(drizzleUrl.endsWith('/.beecodeai-acceptance/beecodeai-acceptance.db')).toBe(true)
  })

  it('显式 DIR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drizzle-config-dir-'))
    tempDirs.push(dir)
    process.env.BEECODEAI_ENV = 'acceptance'
    process.env.BEECODEAI_DIR = dir
    const { drizzleUrl, daemonDbPath } = await loadPaths()
    expect(drizzleUrl).toBe(daemonDbPath)
    expect(drizzleUrl).toBe(join(dir, 'beecodeai-acceptance.db'))
  })

  it('换一个 cwd 后仍然一致（防默认目录漂移）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'drizzle-config-cwd-'))
    tempDirs.push(dir)
    delete process.env.BEECODEAI_ENV
    delete process.env.BEECODEAI_DIR
    const before = process.cwd()
    try {
      process.chdir(dir)
      const { drizzleUrl, daemonDbPath } = await loadPaths()
      expect(drizzleUrl).toBe(daemonDbPath)
    } finally {
      process.chdir(before)
    }
  })
})

/**
 * resolveDataPaths 环境隔离测试（Secure by Default）
 *
 * 覆盖：dev / prod / v4 / v5 / v6 + 大小写 + 显式 DIR 覆盖。
 * DB 路径不再由独立 `BEECODEAI_DB_PATH` 覆盖，只由数据根 + 环境后缀派生。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ENV_NAME = 'BEECODEAI_ENV'
const DIR_NAME = 'BEECODEAI_DIR'

describe('resolveDataPaths 环境隔离', () => {
  let prevEnv: string | undefined
  let prevDir: string | undefined

  beforeEach(() => {
    vi.resetModules()
    prevEnv = process.env[ENV_NAME]
    prevDir = process.env[DIR_NAME]
    delete process.env[ENV_NAME]
    delete process.env[DIR_NAME]
  })

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[ENV_NAME]
    else process.env[ENV_NAME] = prevEnv
    if (prevDir === undefined) delete process.env[DIR_NAME]
    else process.env[DIR_NAME] = prevDir
  })

  async function callResolveDataPaths() {
    const mod = await import('../../src/db/data-paths.js')
    return mod.resolveDataPaths()
  }

  it('无 ENV（默认 dev） → 仓库根 data 目录', async () => {
    const result = await callResolveDataPaths()
    expect(result.dataDir.endsWith('/data')).toBe(true)
    expect(result.dbPath.endsWith('/data/beecodeai-dev.db')).toBe(true)
  })

  it('ENV=dev → 仓库根 data 目录', async () => {
    process.env[ENV_NAME] = 'dev'
    const result = await callResolveDataPaths()
    expect(result.dbPath.endsWith('/data/beecodeai-dev.db')).toBe(true)
  })

  for (const env of ['v4', 'v5', 'v6', 'prod']) {
    it(`ENV=${env} → ~/.beecodeai-${env}/beecodeai-${env}.db`, async () => {
      process.env[ENV_NAME] = env
      const result = await callResolveDataPaths()
      expect(result.dataDir.endsWith(`/.beecodeai-${env}`)).toBe(true)
      expect(result.dbPath.endsWith(`/beecodeai-${env}.db`)).toBe(true)
    })
  }

  it('ENV 大小写不敏感', async () => {
    process.env[ENV_NAME] = 'V4'
    const result = await callResolveDataPaths()
    expect(result.dbPath.endsWith('/beecodeai-v4.db')).toBe(true)
  })

  it('显式 DIR 优先于 ENV，DB 文件名仍按 ENV 后缀', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'daemon-data-paths-'))
    try {
      process.env[ENV_NAME] = 'acceptance'
      process.env[DIR_NAME] = dir
      const result = await callResolveDataPaths()
      expect(result.dataDir).toBe(dir)
      expect(result.dbPath).toBe(join(dir, 'beecodeai-acceptance.db'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

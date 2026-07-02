/**
 * agents.ts 单元测试 — listAgents 排序 + updateAgent 部分更新
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

describe('agents db', () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let agentsModule: typeof import('../../src/db/agents.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-agents-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    agentsModule = await import('../../src/db/agents.js')
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (prevEnv === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = prevEnv
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('listAgents 按 order 排序：有值排前，null 排后，同 order 按 ID 排序', () => {
    const db = dbModule.getDatabase()
    agentsModule.createAgent(db, { id: 'c-agent' }) // null 排最后
    agentsModule.createAgent(db, { id: 'a-agent', order: 1 })
    agentsModule.createAgent(db, { id: 'b-agent', order: 1 }) // 同 order 按 ID
    agentsModule.createAgent(db, { id: 'd-agent', order: 3 })
    const list = agentsModule.listAgents(db)
    expect(list.map((r) => r.id)).toEqual(['a-agent', 'b-agent', 'd-agent', 'c-agent'])
  })

  it('updateAgent 未传 order 时保留已有值', () => {
    const db = dbModule.getDatabase()
    agentsModule.createAgent(db, { id: 'a1', order: 5 })
    agentsModule.updateAgent(db, 'a1', { display_name: 'X' })
    expect(agentsModule.getAgent(db, 'a1')?.order).toBe(5)
  })

  it('updateAgent 传 order=null 清空排序', () => {
    const db = dbModule.getDatabase()
    agentsModule.createAgent(db, { id: 'a1', order: 5 })
    agentsModule.updateAgent(db, 'a1', { order: null })
    expect(agentsModule.getAgent(db, 'a1')?.order).toBeNull()
  })
})

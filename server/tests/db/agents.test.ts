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
  let schema: typeof import('../../src/db/schema.js')

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-agents-'))
    prevEnv = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    agentsModule = await import('../../src/db/agents.js')
    schema = await import('../../src/db/schema.js')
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

  describe('listAgentsByIds', () => {
    it('多 id（≥2）→ 返回全部行', () => {
      const db = dbModule.getDatabase()
      agentsModule.createAgent(db, { id: 'agent-a' })
      agentsModule.createAgent(db, { id: 'agent-b' })
      agentsModule.createAgent(db, { id: 'agent-c' })
      const rows = agentsModule.listAgentsByIds(db, ['agent-a', 'agent-b'])
      expect(rows.map((r) => r.id).sort()).toEqual(['agent-a', 'agent-b'])
    })

    it('单 id → 返回该行', () => {
      const db = dbModule.getDatabase()
      agentsModule.createAgent(db, { id: 'only-one' })
      const rows = agentsModule.listAgentsByIds(db, ['only-one'])
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toBe('only-one')
    })

    it('空列表 → 返回 []', () => {
      const db = dbModule.getDatabase()
      const rows = agentsModule.listAgentsByIds(db, [])
      expect(rows).toEqual([])
    })

    it('部分命中（含不存在的 id）→ 只返回存在的', () => {
      const db = dbModule.getDatabase()
      agentsModule.createAgent(db, { id: 'real-agent' })
      const rows = agentsModule.listAgentsByIds(db, ['real-agent', 'ghost-agent'])
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toBe('real-agent')
    })
  })

  it('updateAgent 传 order=null 清空排序', () => {
    const db = dbModule.getDatabase()
    agentsModule.createAgent(db, { id: 'a1', order: 5 })
    agentsModule.updateAgent(db, 'a1', { order: null })
    expect(agentsModule.getAgent(db, 'a1')?.order).toBeNull()
  })

  it('deleteAgent 同事务永久删除该 Agent 的全部 Memory', () => {
    const db = dbModule.getDatabase()
    agentsModule.createAgent(db, { id: 'a1' })
    agentsModule.createAgent(db, { id: 'a2' })
    db.insert(schema.agentMemories)
      .values([
        {
          agentId: 'a1',
          content: '当前记忆',
          maintainedBy: 'agent',
          lastActivatedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          agentId: 'a1',
          content: '已忘记记忆',
          maintainedBy: 'human',
          lastActivatedAt: 2,
          createdAt: 2,
          updatedAt: 2,
          deletedAt: 3,
        },
        {
          agentId: 'a2',
          content: '其他 Agent 记忆',
          maintainedBy: 'agent',
          lastActivatedAt: 4,
          createdAt: 4,
          updatedAt: 4,
        },
      ])
      .run()

    expect(agentsModule.deleteAgent(db, 'a1')).toBe(true)
    expect(db.select().from(schema.agentMemories).all()).toMatchObject([
      { agentId: 'a2', content: '其他 Agent 记忆' },
    ])
  })
})

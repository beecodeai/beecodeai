import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as memoryService from '../../src/services/agent-memory.js'

const DB_PATH_ENV = 'BEECODEAI_DB_PATH'

type Actor = {
  author_type: 'human' | 'agent'
  author_id: string | null
  author_task_id: string | null
}

interface MutationInput {
  agentId: string
  actor: Actor
  includeForgotten?: boolean
  now?: number
}

interface MemoryState {
  affected_memory_ids?: number[]
  effective_context: { capacity_chars: number; used_chars: number }
  memories: Array<{
    id: number
    agent_id: string
    content: string
    maintained_by: 'human' | 'agent'
    created_task_id: string | null
    last_used_task_id: string | null
    last_activated_at: number
    deleted_at: number | null
    status: 'active' | 'overflow' | 'forgotten'
  }>
}

const service = memoryService as unknown as {
  listAgentMemoryState: (
    db: unknown,
    agentId: string,
    options?: { includeForgotten?: boolean },
  ) => MemoryState
  addAgentMemories: (db: unknown, input: MutationInput & { contents: string[] }) => MemoryState
  reinforceAgentMemories: (db: unknown, input: MutationInput & { ids: number[] }) => MemoryState
  editAgentMemory: (
    db: unknown,
    input: MutationInput & { id: number; content: string },
  ) => MemoryState
  forgetAgentMemories: (db: unknown, input: MutationInput & { ids: number[] }) => MemoryState
  restoreAgentMemories: (db: unknown, input: MutationInput & { ids: number[] }) => MemoryState
  purgeAgentMemories: (db: unknown, input: MutationInput & { ids: number[] }) => MemoryState
}

describe('Agent Memory service', () => {
  let tmpDir: string
  let previousDbPath: string | undefined
  let dbModule: typeof import('../../src/db/database.js')
  let agentsModule: typeof import('../../src/db/agents.js')
  let reposModule: typeof import('../../src/db/repos.js')
  let tasksModule: typeof import('../../src/db/tasks.js')
  let schema: typeof import('../../src/db/schema.js')
  let db: ReturnType<typeof dbModule.getDatabase>
  let task1: string
  let task2: string

  const agentActor = (taskId = task1): Actor => ({
    author_type: 'agent',
    author_id: 'agent-a',
    author_task_id: taskId,
  })
  const humanActor: Actor = {
    author_type: 'human',
    author_id: null,
    author_task_id: null,
  }

  beforeEach(async () => {
    vi.resetModules()
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-memory-'))
    previousDbPath = process.env[DB_PATH_ENV]
    process.env[DB_PATH_ENV] = join(tmpDir, 'test.db')
    dbModule = await import('../../src/db/database.js')
    agentsModule = await import('../../src/db/agents.js')
    reposModule = await import('../../src/db/repos.js')
    tasksModule = await import('../../src/db/tasks.js')
    schema = await import('../../src/db/schema.js')
    db = dbModule.getDatabase()

    agentsModule.createAgent(db, { id: 'agent-a' })
    reposModule.createRepo(db, { id: 'repo-a', git_url: 'git@example/repo-a.git' })
    task1 = tasksModule.createTask(db, { repo_id: 'repo-a', title: 'Task 1' }).id
    task2 = tasksModule.createTask(db, { repo_id: 'repo-a', title: 'Task 2' }).id
    db.update(schema.tasks)
      .set({ agentIds: JSON.stringify(['agent-a']) })
      .where(eq(schema.tasks.repoId, 'repo-a'))
      .run()
  })

  afterEach(() => {
    dbModule.closeDatabase()
    if (previousDbPath === undefined) delete process.env[DB_PATH_ENV]
    else process.env[DB_PATH_ENV] = previousDbPath
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('add 由调用通道决定 maintained_by，并原子返回完整状态', () => {
    const added = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      contents: ['第一条', '第二条'],
      now: 100,
    })

    expect(added.affected_memory_ids).toEqual([1, 2])
    expect(added.memories).toMatchObject([
      {
        id: 2,
        agent_id: 'agent-a',
        content: '第二条',
        maintained_by: 'agent',
        created_task_id: task1,
        last_used_task_id: null,
        last_activated_at: 100,
        status: 'active',
      },
      { id: 1, content: '第一条', maintained_by: 'agent', status: 'active' },
    ])

    const humanAdded = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: humanActor,
      contents: ['Human 记忆'],
      includeForgotten: true,
      now: 200,
    })
    expect(humanAdded.affected_memory_ids).toEqual([3])
    expect(humanAdded.memories[0]).toMatchObject({
      id: 3,
      maintained_by: 'human',
      created_task_id: null,
    })
    expect(memoryService.getEffectiveAgentMemory(db, 'agent-a')).toContain(
      '<memory id="3" maintained_by="human">',
    )
  })

  it('add 批量内容任一为空时整体拒绝且不写入', () => {
    expect(() =>
      service.addAgentMemories(db, {
        agentId: 'agent-a',
        actor: agentActor(),
        contents: ['有效', '   '],
      }),
    ).toThrowError(/内容不能为空/)
    expect(service.listAgentMemoryState(db, 'agent-a').memories).toEqual([])
  })

  it('reinforce 刷新使用 Task，同 Task 重复调用为 no-op', () => {
    const added = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      contents: ['会被使用'],
      now: 100,
    })
    const id = added.affected_memory_ids?.[0] as number

    const reinforced = service.reinforceAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      ids: [id],
      now: 200,
    })
    expect(reinforced.affected_memory_ids).toEqual([id])
    expect(reinforced.memories[0]).toMatchObject({
      last_used_task_id: task1,
      last_activated_at: 200,
    })

    const repeated = service.reinforceAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      ids: [id],
      now: 300,
    })
    expect(repeated.affected_memory_ids).toEqual([])
    expect(repeated.memories[0].last_activated_at).toBe(200)

    const nextTask = service.reinforceAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(task2),
      ids: [id],
      now: 400,
    })
    expect(nextTask.memories[0]).toMatchObject({
      last_used_task_id: task2,
      last_activated_at: 400,
    })
  })

  it('edit 清空旧使用归因；Human 编辑后 Agent 不能再改写', () => {
    const id = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      contents: ['旧正文'],
      now: 100,
    }).affected_memory_ids?.[0] as number
    service.reinforceAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      ids: [id],
      now: 200,
    })

    const edited = service.editAgentMemory(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      id,
      content: 'Agent 修正',
      now: 300,
    })
    expect(edited.memories[0]).toMatchObject({
      content: 'Agent 修正',
      maintained_by: 'agent',
      last_used_task_id: null,
      last_activated_at: 300,
    })

    const humanEdited = service.editAgentMemory(db, {
      agentId: 'agent-a',
      actor: humanActor,
      id,
      content: 'Human 接管',
      now: 400,
    })
    expect(humanEdited.memories[0]).toMatchObject({
      content: 'Human 接管',
      maintained_by: 'human',
    })

    expect(() =>
      service.editAgentMemory(db, {
        agentId: 'agent-a',
        actor: agentActor(task2),
        id,
        content: '越权覆盖',
        now: 500,
      }),
    ).toThrowError(/Human 管理/)
    expect(service.listAgentMemoryState(db, 'agent-a').memories[0].content).toBe('Human 接管')
  })

  it('forget 批量越权时整体回滚；Human 可恢复并永久删除', () => {
    const agentId = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: agentActor(),
      contents: ['Agent 管理'],
      now: 100,
    }).affected_memory_ids?.[0] as number
    const humanId = service.addAgentMemories(db, {
      agentId: 'agent-a',
      actor: humanActor,
      contents: ['Human 管理'],
      now: 200,
    }).affected_memory_ids?.[0] as number

    expect(() =>
      service.forgetAgentMemories(db, {
        agentId: 'agent-a',
        actor: agentActor(),
        ids: [agentId, humanId],
        now: 300,
      }),
    ).toThrowError(/Human 管理/)
    expect(service.listAgentMemoryState(db, 'agent-a').memories).toHaveLength(2)

    const forgotten = service.forgetAgentMemories(db, {
      agentId: 'agent-a',
      actor: humanActor,
      ids: [agentId, humanId],
      includeForgotten: true,
      now: 400,
    })
    expect(forgotten.affected_memory_ids).toEqual([agentId, humanId])
    expect(forgotten.memories.every((item) => item.status === 'forgotten')).toBe(true)

    const restored = service.restoreAgentMemories(db, {
      agentId: 'agent-a',
      actor: humanActor,
      ids: [agentId],
      includeForgotten: true,
      now: 500,
    })
    expect(restored.memories.find((item) => item.id === agentId)).toMatchObject({
      status: 'active',
      maintained_by: 'agent',
      last_activated_at: 500,
    })

    const purged = service.purgeAgentMemories(db, {
      agentId: 'agent-a',
      actor: humanActor,
      ids: [humanId],
      includeForgotten: true,
      now: 600,
    })
    expect(purged.affected_memory_ids).toEqual([humanId])
    expect(purged.memories.map((item) => item.id)).toEqual([agentId])
  })

  it('Agent 写操作要求匹配且仍在 Task 中的身份上下文', () => {
    expect(() =>
      service.addAgentMemories(db, {
        agentId: 'agent-a',
        actor: { author_type: 'agent', author_id: 'other', author_task_id: task1 },
        contents: ['伪造 Agent'],
      }),
    ).toThrowError(/Agent 身份不匹配/)

    db.update(schema.tasks).set({ agentIds: '[]' }).where(eq(schema.tasks.id, task1)).run()
    expect(() =>
      service.addAgentMemories(db, {
        agentId: 'agent-a',
        actor: agentActor(),
        contents: ['已移出 Task'],
      }),
    ).toThrowError(/不是 Task 当前成员/)
  })
})

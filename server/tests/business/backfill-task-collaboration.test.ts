import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  loadTaskBackfillState,
  planTaskCollaborationBackfill,
  runBackfillTaskCollaboration,
  type TaskBackfillState,
} from '../../src/backfill-task-collaboration.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, taskEvents, tasks, taskUserStates, users } from '../../src/db/schema.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

function baseState(overrides: Partial<TaskBackfillState> = {}): TaskBackfillState {
  return {
    activeUserIds: [],
    tasks: [],
    firstCreatedEvents: [],
    agentOwnerUserIdById: new Map(),
    existingStates: [],
    ...overrides,
  }
}

describe('backfill-task-collaboration plan（纯函数）', () => {
  it('human 作者归本人；agent 作者归 Computer owner；多用户 system 留空', () => {
    const plan = planTaskCollaborationBackfill(
      baseState({
        activeUserIds: [1, 2],
        agentOwnerUserIdById: new Map([[5, 2]]),
        tasks: [
          { id: 1, createdByUserId: null, ownerUserId: null, isPinned: false, updatedAt: 1 },
          { id: 2, createdByUserId: null, ownerUserId: null, isPinned: false, updatedAt: 2 },
          { id: 3, createdByUserId: null, ownerUserId: null, isPinned: false, updatedAt: 3 },
        ],
        firstCreatedEvents: [
          { taskId: 1, authorType: 'human', authorId: 1 },
          { taskId: 2, authorType: 'agent', authorId: 5 },
          { taskId: 3, authorType: 'system', authorId: null },
        ],
      }),
    )
    expect(plan.summary.bySource).toEqual({ human: 1, agent: 1, unresolved: 1 })
    expect(plan.changes).toEqual([
      { taskId: 1, createdByUserId: 1, ownerUserId: null, source: 'human' },
      { taskId: 2, createdByUserId: 2, ownerUserId: null, source: 'agent' },
    ])
    expect(plan.unresolvedTaskIds).toEqual([3])
    expect(plan.summary.createdBySet).toBe(2)
    expect(plan.summary.ownerSet).toBe(0)
    expect(plan.summary.watchRows).toBe(2)
  })

  it('单用户实例：system / 无事件任务兜底归唯一用户，负责人也回填', () => {
    const plan = planTaskCollaborationBackfill(
      baseState({
        activeUserIds: [1],
        tasks: [
          { id: 1, createdByUserId: null, ownerUserId: null, isPinned: false, updatedAt: 1 },
          { id: 2, createdByUserId: null, ownerUserId: null, isPinned: false, updatedAt: 2 },
        ],
        firstCreatedEvents: [{ taskId: 1, authorType: 'system', authorId: null }],
      }),
    )
    expect(plan.changes).toEqual([
      { taskId: 1, createdByUserId: 1, ownerUserId: 1, source: 'single-user' },
      { taskId: 2, createdByUserId: 1, ownerUserId: 1, source: 'single-user' },
    ])
    expect(plan.summary.unresolved).toBe(0)
    expect(plan.summary.ownerSet).toBe(2)
  })

  it('置顶按归因创建人回填；已有 watching/pinnedAt 不重复写', () => {
    const plan = planTaskCollaborationBackfill(
      baseState({
        activeUserIds: [1],
        tasks: [{ id: 1, createdByUserId: null, ownerUserId: 1, isPinned: true, updatedAt: 99 }],
        firstCreatedEvents: [{ taskId: 1, authorType: 'human', authorId: 1 }],
        existingStates: [{ taskId: 1, userId: 1, watching: true, pinnedAt: null }],
      }),
    )
    expect(plan.summary.pinnedRows).toBe(1)
    expect(plan.summary.watchRows).toBe(0)
    expect(plan.stateWrites).toEqual([{ taskId: 1, userId: 1, watch: false, pinnedAt: 99 }])
  })
})

describe('backfill-task-collaboration DB（dry-run / apply / 幂等）', () => {
  let target: TestDatabase
  let database: ServerDatabase
  let userId = 0
  let agentId = 0
  let task1 = 0
  let task2 = 0
  let task3 = 0
  let task4 = 0
  let task5 = 0

  beforeAll(async () => {
    target = await createTestDatabase('beecodeai_t43648_backfill')
    database = await openDatabase(target.appUrl)
    const [user] = await database.orm
      .insert(users)
      .values({
        email: 'boss@example.test',
        displayName: 'Boss',
        status: 'active',
        passwordHash: 'hash',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: users.id })
    userId = user?.id ?? 0
    const [computer] = await database.orm
      .insert(computers)
      .values({ ownerUserId: userId, name: 'C', createdAt: 1, updatedAt: 1 })
      .returning({ id: computers.id })
    const [agent] = await database.orm
      .insert(agents)
      .values({
        computerId: computer?.id ?? 0,
        name: 'A',
        description: '',
        runtimeType: 'claude',
        builtinModel: '',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: agents.id })
    agentId = agent?.id ?? 0
    const insertTask = async (title: string, isPinned: boolean, updatedAt: number) => {
      const [row] = await database.orm
        .insert(tasks)
        .values({
          repoId: 1,
          title,
          status: 'open',
          isPinned,
          createdAt: 1,
          updatedAt,
        })
        .returning({ id: tasks.id })
      return row?.id ?? 0
    }
    task1 = await insertTask('human author', false, 11)
    task2 = await insertTask('agent author', false, 12)
    task3 = await insertTask('legacy pinned', true, 333)
    task4 = await insertTask('system author', false, 14)
    task5 = await insertTask('already created', false, 15)
    await database.orm.insert(taskEvents).values([
      { taskId: task1, type: 'task_created', authorType: 'human', authorId: userId, createdAt: 1 },
      { taskId: task2, type: 'task_created', authorType: 'agent', authorId: agentId, createdAt: 1 },
      { taskId: task4, type: 'task_created', authorType: 'system', authorId: null, createdAt: 1 },
    ])
    await database.orm.insert(taskUserStates).values({
      userId,
      taskId: task5,
      lastReadEventId: 7,
      watching: false,
      updatedAt: 1,
    })
    await database.orm.update(tasks).set({ createdByUserId: userId }).where(eq(tasks.id, task5))
  })

  afterAll(async () => {
    await database.close()
    await target.drop()
  })

  async function taskRow(id: number) {
    const [row] = await database.orm
      .select({
        createdByUserId: tasks.createdByUserId,
        ownerUserId: tasks.ownerUserId,
      })
      .from(tasks)
      .where(eq(tasks.id, id))
    return row
  }

  async function stateRow(taskId: number) {
    const [row] = await database.orm
      .select({
        watching: taskUserStates.watching,
        pinnedAt: taskUserStates.pinnedAt,
        lastReadEventId: taskUserStates.lastReadEventId,
      })
      .from(taskUserStates)
      .where(eq(taskUserStates.taskId, taskId))
    return row
  }

  it('dry-run 不写库；apply 回填并保留既有读游标；第二次 apply 幂等', async () => {
    const messages: string[] = []
    const dry = await runBackfillTaskCollaboration({
      orm: database.orm,
      apply: false,
      write: (value) => messages.push(value),
    })
    expect(messages.join('\n')).toContain('DRY-RUN')
    expect(dry.summary.createdBySet).toBe(4)
    expect(dry.summary.pinnedRows).toBe(1)
    expect((await taskRow(task1))?.createdByUserId).toBeNull()

    await runBackfillTaskCollaboration({
      orm: database.orm,
      apply: true,
      at: 1000,
      write: () => {},
    })
    for (const id of [task1, task2, task3, task4, task5]) {
      const row = await taskRow(id)
      expect(row?.createdByUserId).toBe(userId)
      expect(row?.ownerUserId).toBe(userId)
    }
    expect((await stateRow(task3))?.pinnedAt).toBe(333)
    const t5 = await stateRow(task5)
    expect(t5?.watching).toBe(true)
    expect(t5?.lastReadEventId).toBe(7)

    const second = await runBackfillTaskCollaboration({
      orm: database.orm,
      apply: true,
      at: 2000,
      write: () => {},
    })
    expect(second.summary.createdBySet).toBe(0)
    expect(second.summary.ownerSet).toBe(0)
    expect(second.summary.watchRows).toBe(0)
    expect(second.summary.pinnedRows).toBe(0)

    const state = await loadTaskBackfillState(database.orm)
    const plan = planTaskCollaborationBackfill(state)
    expect(plan.changes).toEqual([])
    expect(plan.stateWrites).toEqual([])
  })
})

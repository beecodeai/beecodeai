import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runAgentSelfTest } from '../../src/agent-self-test.js'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, tasks, teams, users } from '../../src/db/schema.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { createSecretBox } from '../../src/secret-box.js'
import { planSessionTargetInTransaction } from '../../src/session-planner.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

/**
 * 归属完整性：**不使用** openTestDatabase（因此没有 test_fill_session_scope 触发器），
 * 直接跑两个生产写入入口，证明三列是生产代码自己写的，而不是夹具补的。
 */
describe('Session scope is written by production paths (no fixture trigger)', () => {
  let target: TestDatabase
  let db: ServerDatabase
  let ownerId: number
  let teamId: number
  let repoId: number
  let computerId: number
  let agentId: number
  let publisher: CommittedChangePublisher

  beforeEach(async () => {
    target = await createTestDatabase('session_scope_writes')
    db = await openDatabase(target.appUrl)
    const now = Date.now()

    const [owner] = await db.orm
      .insert(users)
      .values({
        account: 'owner@example.test',
        displayName: 'owner',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: users.id })
    ownerId = Number(owner?.id)

    // 自检路径需要 system 团队，而 system 团队要求存在 active 超管。
    await db.orm.insert(users).values({
      account: 'admin@example.test',
      displayName: 'admin',
      status: 'active',
      isSuperAdmin: true,
      createdAt: now,
      updatedAt: now,
    })

    const [team] = await db.orm
      .insert(teams)
      .values({
        ownerUserId: ownerId,
        name: 'scope-team',
        agentIds: [],
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    teamId = Number(team?.id)

    const [computer] = await db.orm
      .insert(computers)
      .values({
        ownerUserId: ownerId,
        name: 'scope-pc',
        tokenHash: computerTokenHash('1.' + 'a'.repeat(43)),
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: computers.id })
    computerId = Number(computer?.id)

    const [agent] = await db.orm
      .insert(agents)
      .values({
        name: 'scope-agent',
        computerId,
        runtimeType: 'claude',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: agents.id })
    agentId = Number(agent?.id)

    const [repo] = await db.orm
      .insert(repos)
      .values({ teamId, name: 'scope-repo', repoType: 'empty', createdAt: now, updatedAt: now })
      .returning({ id: repos.id })
    repoId = Number(repo?.id)

    publisher = new CommittedChangePublisher(new GlobalEventPublisher(), new TaskEventPublisher())
  })

  afterEach(async () => {
    await db.close()
    await target.drop()
  })

  const seedTask = async () => {
    const now = Date.now()
    const [task] = await db.orm
      .insert(tasks)
      .values({
        repoId,
        teamId,
        title: 'scope task',
        description: '',
        status: 'open',
        timezone: 'Asia/Shanghai',
        agentIds: [agentId],
        executorAgentId: agentId,
        createdAt: now,
        updatedAt: now,
        workflowStage: 'developing',
      })
      .returning({ id: tasks.id })
    return Number(task?.id)
  }

  it('planner（planSessionTargetInTransaction）显式写入 teamId / ownerUserId / repoId', async () => {
    const taskId = await seedTask()
    await publisher.transaction(db.orm, async (tx, changes) => {
      await planSessionTargetInTransaction(tx, taskId, Date.now(), {}, changes)
    })
    const [row] = await db.orm
      .select({
        teamId: sessions.teamId,
        ownerUserId: sessions.ownerUserId,
        repoId: sessions.repoId,
      })
      .from(sessions)
      .where(eq(sessions.taskId, taskId))
    expect(Number(row?.teamId)).toBe(teamId)
    expect(Number(row?.ownerUserId)).toBe(ownerId)
    expect(Number(row?.repoId)).toBe(repoId)
  })

  it('Agent 自检建会话时显式写入三列（system 团队 / system 库 / 电脑 owner）', async () => {
    const ctx = {
      deps: {
        db,
        secretBox: createSecretBox(),
        daemonClient: { messages: async () => ({ events: [] }) },
        coordinator: { enqueueTask() {}, enqueueSession() {} },
      },
      requestId: 'scope-self-test',
      humanPrincipal: null,
      agentPrincipal: { agentId, computerId },
    } as unknown as HandlerCtx
    // 没有 daemon 可连：relay 立刻失败，但任务与会话已经在事务里落库。
    const failingRelay = (async () => {
      throw new Error('no daemon in test')
    }) as unknown as Parameters<typeof runAgentSelfTest>[3]
    await expect(runAgentSelfTest(ctx, agentId, 200, failingRelay)).rejects.toBeTruthy()

    const rows = await db.orm
      .select({
        teamId: sessions.teamId,
        ownerUserId: sessions.ownerUserId,
        repoId: sessions.repoId,
      })
      .from(sessions)
    const selfTest = rows.find(
      (row) => Number(row.ownerUserId) === ownerId && Number(row.teamId) !== teamId,
    )
    expect(selfTest).toBeDefined()
    expect(Number(selfTest?.teamId)).toBeGreaterThan(0)
    expect(Number(selfTest?.repoId)).toBeGreaterThan(0)
    expect(Number(selfTest?.teamId)).not.toBe(teamId)
  })
})

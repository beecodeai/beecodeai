import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createCommittedChangeSet } from '../../src/committed-changes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, tasks, teams } from '../../src/db/schema.js'
import { planSessionTarget } from '../../src/session-planner.js'
import { recordTaskEvent } from '../../src/task-events.js'
import {
  createTestDatabase,
  installTestSessionScopeFill,
  type TestDatabase,
} from '../fixtures/postgres.js'

let provisioned: TestDatabase
let db: ServerDatabase

beforeEach(async () => {
  provisioned = await createTestDatabase('session_planner')
  db = await openDatabase(provisioned.appUrl)
  await installTestSessionScopeFill(db)
  await db.orm.insert(computers).values({
    id: 1,
    ownerUserId: 1,
    name: 'computer',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(agents).values({
    id: 1,
    computerId: 1,
    name: 'agent',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm
    .insert(teams)
    .values({ id: 1, ownerUserId: 1, name: 'planner-team', createdAt: 1, updatedAt: 1 })
  await db.orm.insert(repos).values({
    id: 1,
    teamId: 1,
    name: 'repo',
    repoType: 'git',
    gitUrl: 'https://github.com/example/repo.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    teamId: 1,
    title: 'task',
    status: 'open',
    timezone: 'Asia/Shanghai',
    agentIds: [1],
    createdAt: 1,
    updatedAt: 1,
  })
})

afterEach(async () => {
  await db.close()
  await provisioned.drop()
})

it('creates one active session when concurrent planners target the same task and agent', async () => {
  const [first, second] = await Promise.all([
    planSessionTarget(db.orm, 1, 2),
    planSessionTarget(db.orm, 1, 2),
  ])

  const rows = await db.orm.select().from(sessions)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'active',
  })
  const [binding] = await db.orm
    .select({ sessionComputerId: sessions.computerId, agentComputerId: agents.computerId })
    .from(sessions)
    .innerJoin(agents, eq(agents.id, sessions.agentId))
  expect(binding).toEqual({ sessionComputerId: 1, agentComputerId: 1 })
  expect([...first.ensure, ...second.ensure]).toHaveLength(2)
  expect(new Set([...first.ensure, ...second.ensure].map((item) => item.sessionId))).toEqual(
    new Set([rows[0]?.id]),
  )
})

it('reactivates the newest reusable ended session and clears its end metadata', async () => {
  await db.orm.insert(sessions).values([
    {
      id: 10,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'close',
      desiredEndedAt: 10,
      createdAt: 1,
      updatedAt: 10,
    },
    {
      id: 11,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'task_lifecycle',
      desiredEndedAt: 20,
      createdAt: 2,
      updatedAt: 20,
    },
  ])

  const plan = await planSessionTarget(db.orm, 1, 30)

  const rows = await db.orm.select().from(sessions)
  expect(rows).toHaveLength(2)
  expect(rows.find((row) => row.id === 11)).toMatchObject({
    desiredState: 'active',
    desiredReason: null,
    desiredEndedAt: null,
    updatedAt: 30,
  })
  expect(plan.ensure).toEqual([{ sessionId: 11, taskId: 1, agentId: 1, computerId: 1 }])
})

it('forceNewSessionAgents 不复用 ended 会话，强制新建（上下文重置路径）', async () => {
  await db.orm.insert(sessions).values({
    id: 10,
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'ended',
    desiredReason: 'close',
    desiredEndedAt: 10,
    createdAt: 1,
    updatedAt: 10,
  })

  const plan = await planSessionTarget(db.orm, 1, 30, { forceNewSessionAgents: [1] })

  const rows = await db.orm.select().from(sessions)
  expect(rows).toHaveLength(2)
  // 可复用的 close 旧会话不被复活
  expect(rows.find((row) => row.id === 10)).toMatchObject({
    desiredState: 'ended',
    desiredReason: 'close',
  })
  const active = rows.find((row) => row.desiredState === 'active')
  expect(active?.id).not.toBe(10)
  expect(plan.ensure).toEqual([{ sessionId: active?.id, taskId: 1, agentId: 1, computerId: 1 }])
})

it('creates a new session when ended history is permanently abandoned', async () => {
  await db.orm.insert(sessions).values([
    {
      id: 10,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'abandon',
      desiredEndedAt: 10,
      createdAt: 1,
      updatedAt: 10,
    },
    {
      id: 11,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'computer_deleted',
      desiredEndedAt: 20,
      createdAt: 2,
      updatedAt: 20,
    },
  ])

  const plan = await planSessionTarget(db.orm, 1, 30)

  const rows = await db.orm.select().from(sessions)
  expect(rows).toHaveLength(3)
  const active = rows.find((row) => row.desiredState === 'active')
  expect(active?.id).not.toBe(10)
  expect(active?.id).not.toBe(11)
  expect(plan.ensure).toEqual([{ sessionId: active?.id, taskId: 1, agentId: 1, computerId: 1 }])
})

it('reactivates the session in the same transaction that records an agent-visible event', async () => {
  await db.orm.insert(sessions).values({
    id: 10,
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'ended',
    desiredReason: 'close',
    desiredEndedAt: 10,
    createdAt: 1,
    updatedAt: 10,
  })

  const changes = createCommittedChangeSet()
  await db.orm.transaction(async (tx) => {
    await recordTaskEvent(
      tx,
      {
        taskId: 1,
        type: 'comment',
        author: { type: 'user', id: null, taskId: null },
        content: 'continue',
        at: 20,
      },
      changes,
    )
    const [inside] = await tx.select().from(sessions).where(eq(sessions.id, 10))
    expect(inside?.desiredState).toBe('active')
  })

  expect(changes.sessions.get(10)).toMatchObject({ kind: 'updated' })
})

it('reopens a task with every agent paused and no active session', async () => {
  await db.orm.insert(sessions).values({
    id: 10,
    taskId: 1,
    agentId: 1,
    computerId: 1,
    desiredState: 'active',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.update(tasks).set({ status: 'closed', closedAt: 10 }).where(eq(tasks.id, 1))

  await db.orm.transaction((tx) =>
    recordTaskEvent(
      tx,
      {
        taskId: 1,
        type: 'task_reopened',
        author: { type: 'user', id: null, taskId: null },
        at: 20,
      },
      createCommittedChangeSet(),
    ),
  )

  const [task] = await db.orm.select().from(tasks).where(eq(tasks.id, 1))
  const [session] = await db.orm.select().from(sessions).where(eq(sessions.id, 10))
  expect(task).toMatchObject({
    status: 'open',
    agentIds: [],
    pausedAgentIds: [1],
  })
  expect(session).toMatchObject({
    desiredState: 'ended',
    desiredReason: 'task_lifecycle',
    desiredEndedAt: 20,
  })
})

it('resets reusable sessions when reopening after the cleanup window', async () => {
  await db.orm.insert(sessions).values([
    {
      id: 10,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'task_lifecycle',
      desiredEndedAt: 10,
      createdAt: 1,
      updatedAt: 10,
    },
    {
      id: 11,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      createdAt: 2,
      updatedAt: 10,
    },
    {
      id: 12,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      desiredState: 'ended',
      desiredReason: 'computer_deleted',
      createdAt: 3,
      updatedAt: 10,
    },
  ])
  await db.orm
    .update(tasks)
    .set({ status: 'closed', closedAt: 10, agentIds: [] })
    .where(eq(tasks.id, 1))

  const changes = createCommittedChangeSet()
  await db.orm.transaction((tx) =>
    recordTaskEvent(
      tx,
      {
        taskId: 1,
        type: 'task_reopened',
        author: { type: 'user', id: null, taskId: null },
        at: 20,
        resetSessions: true,
      },
      changes,
    ),
  )

  const rows = await db.orm.select().from(sessions)
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 10, desiredState: 'ended', desiredReason: 'abandon' }),
      expect.objectContaining({ id: 11, desiredState: 'ended', desiredReason: 'abandon' }),
      // 电脑已删除的会话保持原结束原因，不参与重置。
      expect.objectContaining({
        id: 12,
        desiredState: 'ended',
        desiredReason: 'computer_deleted',
      }),
    ]),
  )
  expect(changes.sessions.get(10)).toMatchObject({ kind: 'updated' })
  expect(changes.sessions.get(11)).toMatchObject({ kind: 'updated' })
  expect(changes.sessions.has(12)).toBe(false)

  // 恢复 Agent 时必须新建会话，不能复用被重置的会话。
  await db.orm
    .update(tasks)
    .set({ agentIds: [1], pausedAgentIds: [] })
    .where(eq(tasks.id, 1))
  const plan = await planSessionTarget(db.orm, 1, 30)
  expect(plan.ensure).toHaveLength(1)
  expect(plan.ensure[0]?.sessionId).not.toBe(10)
  expect(plan.ensure[0]?.sessionId).not.toBe(11)
})

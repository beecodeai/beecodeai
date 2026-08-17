import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { agents, computers, repos, sessions, tasks } from '../../src/db/schema.js'
import { planSessionTarget } from '../../src/session-planner.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

let provisioned: TestDatabase
let db: ServerDatabase

beforeEach(async () => {
  provisioned = await createTestDatabase('session_planner')
  db = await openDatabase(provisioned.appUrl)
  await db.orm.insert(computers).values({ id: 1, name: 'computer', createdAt: 1, updatedAt: 1 })
  await db.orm.insert(agents).values({
    id: 1,
    computerId: 1,
    name: 'agent',
    runtimeType: 'claude',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(repos).values({
    id: 1,
    name: 'repo',
    repoType: 'git',
    gitUrl: 'https://github.com/example/repo.git',
    createdAt: 1,
    updatedAt: 1,
  })
  await db.orm.insert(tasks).values({
    id: 1,
    repoId: 1,
    title: 'task',
    status: 'open',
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
  expect(rows[0]).toMatchObject({ taskId: 1, agentId: 1, desiredState: 'active' })
  expect([...first.ensure, ...second.ensure]).toHaveLength(2)
  expect(new Set([...first.ensure, ...second.ensure].map((item) => item.sessionId))).toEqual(
    new Set([rows[0]?.id]),
  )
})

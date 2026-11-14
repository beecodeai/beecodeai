import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { collectCheckup } from '../../src/checkup.js'
import { computers, type EngineObservation } from '../../src/db/schema.js'
import { ensureSystemTestRepo } from '../../src/system-test-repo.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
const reachable = new Set<number>()

beforeEach(async () => {
  target = await openTestDatabase('checkup')
  reachable.clear()
  await target.client.query(`
    INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","isReadOnly","createdAt","updatedAt")
    VALUES
      (1,'admin@test','Admin','active','x',true,false,1,1),
      (2,'second@test','Second','active','x',false,false,1,1),
      (3,'readonly@test','ReadOnly','active','x',false,true,1,1),
      (4,'nopassword@test','NoPassword','active',NULL,false,false,1,1),
      (5,'disabled@test','Disabled','disabled','x',false,false,1,1);
  `)
})
afterEach(async () => {
  await target.cleanup()
})

async function addComputer(
  id: number,
  states: Record<string, EngineObservation> | null = null,
): Promise<void> {
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","lastEngineStatesJson","createdAt","updatedAt")
     VALUES ($1,1,$2,$3,1,1)`,
    [id, 'C' + id, states === null ? null : JSON.stringify(states)],
  )
}

async function addAgent(id: number, computerId: number, runtimeType: string): Promise<void> {
  await target.client.query(
    `INSERT INTO "agents" ("id","computerId","name","runtimeType","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,1,1)`,
    [id, computerId, 'A' + id, runtimeType],
  )
}

async function addRepo(
  id: number,
  teamId: number,
  repoType = 'empty',
  deleted = false,
): Promise<void> {
  await target.client.query(
    `INSERT INTO "repos" ("id","teamId","name","repoType","deletedAt","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,1,1)`,
    [id, teamId, 'R' + id, repoType, deleted ? 1 : null],
  )
}

async function addTask(id: number, repoId: number, teamId: number, updatedAt = 1): Promise<void> {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","teamId","title","status","workflowStage","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,'open','discussing',1,$5)`,
    [id, repoId, teamId, 'T' + id, updatedAt],
  )
}

async function addSession(
  id: number,
  taskId: number,
  agentId: number,
  computerId: number,
  lastStatus: string,
): Promise<void> {
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,'active',$5,1,1)`,
    [id, taskId, agentId, computerId, lastStatus],
  )
}

async function addEvent(taskId: number, type: string, authorType: string): Promise<void> {
  await target.client.query(
    `INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt") VALUES ($1,$2,$3,1)`,
    [taskId, type, authorType],
  )
}

function collect(initialized = true) {
  return collectCheckup({
    db: target.database,
    serverId: 'srv-1',
    buildId: '20261114120000-abcdef123456',
    isInitialized: async () => initialized,
    isComputerReachable: (computerId) => reachable.has(computerId),
  })
}

it('reports an uninitialized instance with empty counts', async () => {
  const payload = await collect(false)
  expect(payload).toEqual({
    serverId: 'srv-1',
    buildId: '20261114120000-abcdef123456',
    stage: 'uninitialized',
    blockedBy: null,
    computersCount: 0,
    onlineComputersCount: 0,
    tasksCount: 0,
    usersCount: 2,
    gitReposCount: 0,
    lastTaskActiveAt: null,
    runtimeTypes: null,
  })
})

it('reports computer_offline when initialized with no online computer', async () => {
  await addComputer(10)
  const payload = await collect()
  expect(payload.stage).toBe('initialized')
  expect(payload.computersCount).toBe(1)
  expect(payload.onlineComputersCount).toBe(0)
  expect(payload.blockedBy).toBe('computer_offline')
})

it('reports engine_failed only when no engine is available', async () => {
  await addComputer(10, { claude: 'failed', codex: 'unavailable' })
  reachable.add(10)
  expect((await collect()).blockedBy).toBe('engine_failed')

  await target.database.orm
    .update(computers)
    .set({ lastEngineStatesJson: { claude: 'available', codex: 'failed' } })
    .where(eq(computers.id, 10))
  expect((await collect()).blockedBy).toBeNull()
})

it('reports model_failed when the last model test failed', async () => {
  await addComputer(10, { claude: 'available' })
  reachable.add(10)
  await target.database.orm
    .update(computers)
    .set({ lastModelTestStatus: 'failed' })
    .where(eq(computers.id, 10))
  expect((await collect()).blockedBy).toBe('model_failed')
})

it('takes the online computer with the smallest id for initialized', async () => {
  await addComputer(10, { claude: 'failed' })
  await addComputer(11, { claude: 'available' })
  reachable.add(10)
  reachable.add(11)
  const payload = await collect()
  expect(payload.onlineComputersCount).toBe(2)
  expect(payload.blockedBy).toBe('engine_failed')
})

it('agentCreated checks only the scope agent computer for computer_offline', async () => {
  await addComputer(10)
  await addComputer(20)
  await addAgent(30, 10, 'claude')
  reachable.add(20)
  expect((await collect()).blockedBy).toBe('computer_offline')
})

it('agentCreated reads the scope agent engine state', async () => {
  await addComputer(10, { claude: 'unavailable' })
  await addAgent(30, 10, 'claude')
  reachable.add(10)
  const payload = await collect()
  expect(payload.stage).toBe('agentCreated')
  expect(payload.blockedBy).toBe('engine_failed')
})

it('ignores failed agent self-test sessions in the system team', async () => {
  await addComputer(10, { claude: 'available' })
  await addAgent(30, 10, 'claude')
  reachable.add(10)
  const system = await ensureSystemTestRepo(target.database.orm)
  await addTask(1, system.repoId, system.teamId)
  await addSession(1, 1, 30, 10, 'failed')

  const payload = await collect()
  expect(payload.stage).toBe('agentCreated')
  expect(payload.blockedBy).toBeNull()
})

it('reports first_run_failed for a failed session in a user task', async () => {
  await addComputer(10, { claude: 'available' })
  await addAgent(30, 10, 'claude')
  reachable.add(10)
  await addRepo(1, target.defaultTeamId)
  await addTask(1, 1, target.defaultTeamId)
  await addSession(1, 1, 30, 10, 'turn_error')

  expect((await collect()).blockedBy).toBe('first_run_failed')
})

it('reaches firstRunPassed only with an agent comment outside the system team', async () => {
  await addComputer(10, { claude: 'available' })
  await addAgent(30, 10, 'claude')
  reachable.add(10)
  const system = await ensureSystemTestRepo(target.database.orm)
  await addTask(1, system.repoId, system.teamId)
  await addEvent(1, 'comment', 'agent')
  expect((await collect()).stage).toBe('agentCreated')

  await addRepo(2, target.defaultTeamId)
  await addTask(2, 2, target.defaultTeamId, 50)
  await addEvent(2, 'comment', 'agent')
  const payload = await collect()
  expect(payload.stage).toBe('firstRunPassed')
  expect(payload.blockedBy).toBeNull()
  expect(payload.tasksCount).toBe(1)
  expect(payload.lastTaskActiveAt).toBe(50)
})

it('counts only real users and non-system git repos, and dedupes runtime types', async () => {
  await addComputer(10)
  await addAgent(30, 10, 'codex')
  await addAgent(31, 10, 'claude')
  await addAgent(32, 10, 'codex')
  const system = await ensureSystemTestRepo(target.database.orm)
  await addRepo(10, target.defaultTeamId, 'git')
  await addRepo(11, target.defaultTeamId, 'builtin_gitea', true)
  await addRepo(12, system.teamId, 'git')

  const payload = await collect()
  expect(payload.usersCount).toBe(2)
  expect(payload.gitReposCount).toBe(1)
  expect(payload.runtimeTypes).toBe('claude,codex')
})

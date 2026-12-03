import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let tokenA: string
let tokenB: string
let tokenC: string
let tokenS: string
let userA: number
let userB: number
let userS: number
const computerAToken = `1.${'A'.repeat(43)}`
const computerBToken = `2.${'B'.repeat(43)}`
const computerSToken = `3.${'C'.repeat(43)}`

async function userIdByLabel(label: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    [`${label}-%`],
  )
  if (!row) throw new Error(`missing user ${label}`)
  return Number(row.id)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-session-control-'))
  target = await openTestDatabase('task_session_control')
  const db = target.database
  tokenA = await seedHumanSession(db, 'ctl-a')
  tokenB = await seedHumanSession(db, 'ctl-b')
  tokenC = await seedHumanSession(db, 'ctl-c')
  tokenS = await seedHumanSession(db, 'ctl-s', { isSuperAdmin: true })
  userA = await userIdByLabel('ctl-a')
  userB = await userIdByLabel('ctl-b')
  userS = await userIdByLabel('ctl-s')
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1),(2,$4,$5,$6,1,1),(3,$7,$8,$9,1,1)',
    [
      userA,
      'CA',
      computerTokenHash(computerAToken),
      userB,
      'CB',
      computerTokenHash(computerBToken),
      userS,
      'CS',
      computerTokenHash(computerSToken),
    ],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$1,1,$3,1,1),(2,$2,2,$3,1,1),(3,$4,3,$3,1,1)',
    ['A1', 'B1', 'claude', 'S1'],
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES (1,$1,$3,$4,1,1,1),(2,$2,$3,$4,1,1,1),(3,\'R3\',$3,$4,(SELECT "id" FROM "teams" WHERE "ownerUserId"=$5 AND "name" LIKE \'personal-%\' ORDER BY "id" LIMIT 1),1,1)',
    ['R1', 'R2', 'git', 'git@example/r.git', userB],
  )
  await target.client.query(
    'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES ((SELECT "teamId" FROM "repos" WHERE "id"=1),$1,1,1)',
    [userB],
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","teamId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,1,$1,$3,$5::jsonb,1,1,$4,false,$9,1,1),(2,1,1,$1,$3,$6::jsonb,NULL,NULL,$4,false,$9,1,1),(3,2,1,$1,$3,$7::jsonb,NULL,NULL,$4,false,$10,1,1),(4,3,(SELECT "teamId" FROM "repos" WHERE "id"=3),$2,$3,$8::jsonb,1,1,$4,false,$10,1,1)',
    ['T1', 'T2', 'open', 'discussing', '[1]', '[]', '[]', '[1]', userA, userB],
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$1,1,1),(2,4,1,1,$1,1,1),(3,1,3,3,$1,1,1)',
    ['active'],
  )
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(token: string, method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(computerToken: string, sessionId: number, method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

const agentMention = (id: number, name: string) => `[@${name}](mention://agent/${id})`

describe('S4 task & session control', () => {
  it('task access: non-member 403, member 200', async () => {
    expect((await rpc(tokenC, 'task/update', { id: 1, title: 'x' })).response.status).toBe(403)
    expect((await rpc(tokenC, 'task/get', { id: 1 })).response.status).toBe(403)
    expect(
      (await rpc(tokenC, 'comment/create', { taskId: 1, content: 'hi' })).response.status,
    ).toBe(403)
    expect((await rpc(tokenB, 'task/update', { id: 1, title: 'renamed' })).response.status).toBe(
      200,
    )
  })

  it('session read+control: member 200, non-member 403, list filtered', async () => {
    expect((await rpc(tokenC, 'session/get', { sessionId: 1 })).response.status).toBe(403)
    expect((await rpc(tokenB, 'session/get', { sessionId: 1 })).response.status).toBe(200)
    expect((await rpc(tokenC, 'session/list', { taskId: 1 })).body.items).toHaveLength(0)
    const bItems = (await rpc(tokenB, 'session/list', { taskId: 1 })).body.items as Array<{
      id: number
    }>
    expect(bItems.map((row) => Number(row.id)).sort()).toEqual([1, 3])
    expect((await rpc(tokenC, 'session/close', { sessionId: 1 })).response.status).toBe(403)
    expect((await rpc(tokenB, 'session/close', { sessionId: 1 })).response.status).toBe(200)
  })

  it('device owner (non-member) can read and control sessions on own computer', async () => {
    expect((await rpc(tokenA, 'session/get', { sessionId: 2 })).response.status).toBe(200)
    expect((await rpc(tokenC, 'session/get', { sessionId: 2 })).response.status).toBe(403)
    expect((await rpc(tokenA, 'session/close', { sessionId: 2 })).response.status).toBe(200)
  })

  it('task/close: ordinary Agent 403, privileged Agent 200', async () => {
    expect((await agentRpc(computerAToken, 1, 'task/close', { id: 1 })).response.status).toBe(403)
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    expect((await agentRpc(computerAToken, 1, 'task/close', { id: 1 })).response.status).toBe(200)
  })

  it('task/close: human member 200, non-member 403', async () => {
    expect((await rpc(tokenC, 'task/close', { id: 1 })).response.status).toBe(403)
    expect((await rpc(tokenB, 'task/close', { id: 2 })).response.status).toBe(200)
  })

  it('task/update requires membership on the current repo', async () => {
    expect((await rpc(tokenC, 'task/update', { id: 2, repoId: 2 })).response.status).toBe(403)
    expect((await rpc(tokenB, 'task/update', { id: 2, repoId: 2 })).response.status).toBe(200)
    expect((await rpc(tokenA, 'task/update', { id: 2, repoId: 2 })).response.status).toBe(200)
  })

  it("team/addAgent: only own Agent; nobody can add another owner's", async () => {
    expect((await rpc(tokenB, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
    expect((await rpc(tokenB, 'team/addAgent', { teamId: 1, agentId: 1 })).response.status).toBe(
      403,
    )
    expect((await rpc(tokenA, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      403,
    )
    // 超管也只能加自己的 Agent（B10 收紧）
    expect((await rpc(tokenS, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      403,
    )
  })

  it('team/removeAgent: own Agent by member; owner/superadmin can remove others', async () => {
    expect((await rpc(tokenB, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
    expect((await rpc(tokenB, 'team/removeAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
    expect((await rpc(tokenB, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
    expect((await rpc(tokenB, 'team/removeAgent', { teamId: 1, agentId: 1 })).response.status).toBe(
      403,
    )
    expect((await rpc(tokenA, 'team/removeAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
  })

  it('@new Agent: unshared only owner, shared to repo any member', async () => {
    expect(
      (
        await rpc(tokenA, 'comment/create', {
          taskId: 1,
          content: agentMention(2, 'B1'),
          agentChanges: [{ action: 'assign_agent', agentId: 2 }],
        })
      ).response
        .status,
    ).toBe(409)
    expect((await rpc(tokenB, 'team/addAgent', { teamId: 1, agentId: 2 })).response.status).toBe(
      200,
    )
    expect(
      (
        await rpc(tokenA, 'comment/create', {
          taskId: 1,
          content: agentMention(2, 'B1'),
          agentChanges: [{ action: 'assign_agent', agentId: 2 }],
        })
      ).response
        .status,
    ).toBe(200)
    expect(
      (
        await rpc(tokenA, 'comment/create', {
          taskId: 1,
          content: agentMention(1, 'A1'),
          agentChanges: [{ action: 'assign_agent', agentId: 1 }],
        })
      ).response
        .status,
    ).toBe(200)
  })

  it('session/list device-owner branch is Human-only (Agent does not inherit)', async () => {
    const asAgent = await agentRpc(computerAToken, 1, 'session/list', {})
    const agentIds = (asAgent.body.items as Array<{ id: number }>).map((row) => Number(row.id))
    expect(agentIds).toContain(1) // repo1 成员可见
    expect(agentIds).not.toContain(2) // repo3 非成员；Agent 不享受设备 owner 豁免
    const asHuman = await rpc(tokenA, 'session/list', {})
    const humanIds = (asHuman.body.items as Array<{ id: number }>).map((row) => Number(row.id))
    expect(humanIds).toContain(2) // Human 设备主人可见
  })

  it('superadmin-owned Agent does not inherit superadmin: Agent gate 403', async () => {
    const created = await rpc(tokenA, 'credential/create', {
      name: 'Deploy S',
      scope: 'team',
      teamId: 1,
      envText: 'A=B',
    })
    expect(created.response.status).toBe(200)
    const id = Number(created.body.id)
    const res = await agentRpc(computerSToken, 3, 'credential/get', { id })
    expect(res.response.status).toBe(403)
    expect(res.body.code).toBe('PermissionDenied')
  })

  it('credential management: ordinary Agent 403, human member 200, superadmin 200', async () => {
    const created = await rpc(tokenA, 'credential/create', {
      name: 'Deploy',
      scope: 'team',
      teamId: 1,
      envText: 'A=B',
    })
    expect(created.response.status).toBe(200)
    const id = Number(created.body.id)
    expect((await rpc(tokenB, 'credential/get', { id })).response.status).toBe(200)
    expect((await agentRpc(computerAToken, 1, 'credential/get', { id })).response.status).toBe(403)
    expect((await rpc(tokenS, 'credential/get', { id })).response.status).toBe(200)
  })

  it('Agent credential read: undeclared 403 with task authorization message, declared 200', async () => {
    const created = await rpc(tokenA, 'credential/create', {
      name: 'Read After Authorize',
      scope: 'team',
      teamId: 1,
      envText: 'A=B',
    })
    expect(created.response.status).toBe(200)
    const id = Number(created.body.id)

    for (const method of ['credential/get', 'credential/reveal']) {
      const denied = await agentRpc(computerAToken, 1, method, { id })
      expect(denied.response.status).toBe(403)
      expect(denied.body).toMatchObject({
        code: 'PermissionDenied',
        message: '该凭证未授权给本任务',
      })
    }

    const authorized = await rpc(tokenA, 'task/authorizeCredential', {
      taskId: 1,
      credentialId: id,
    })
    expect(authorized.response.status).toBe(200)
    for (const method of ['credential/get', 'credential/reveal']) {
      expect((await agentRpc(computerAToken, 1, method, { id })).response.status).toBe(200)
    }
  })
})

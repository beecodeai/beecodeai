/**
 * 凭证权限修复 + Agent 自助创建/查看（任务 43889）。
 *
 * 覆盖提案 v3 的四条规则：
 * 1. Agent 不再继承电脑 owner 的 isSuperAdmin；Boss 等价只来自「特权执行者」。
 * 2. 创建放开（不需要特权）；Agent 只能建当前任务 / 当前任务所属库，跨库拒绝。
 * 3. Agent 创建即并入当前任务声明集，任务内 Agent 能 use、get/reveal。
 * 4. Agent 不能删除凭证（audience=human，Agent 根本调不到 credential/delete）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let api: Server
let base: string
let tokenU1: string
let tokenU2: string
let u1: number
let u2: number

const computerToken1 = `1.${'A'.repeat(43)}`
const computerToken2 = `2.${'B'.repeat(43)}`

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-credential-perms-'))
  target = await openTestDatabase('agent_credential_perms')
  tokenU1 = await seedHumanSession(target.database, 'owner')
  tokenU2 = await seedHumanSession(target.database, 'superadmin', { isSuperAdmin: true })
  const users = await target.client.query<{ id: number }>('SELECT "id" FROM "users" ORDER BY "id"')
  u1 = Number(users.rows[0]?.id)
  u2 = Number(users.rows[1]?.id)
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt") VALUES
      (1,$1,'C1',$2,1,1),
      (2,$3,'C2',$4,1,1)`,
    [u1, computerToken1, u2, computerToken2],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  setTestDaemonEndpoint(2, 'http://127.0.0.1:1')
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES
      (1,'Agent ex t1',1,'claude',1,1),
      (2,'Agent ex t2',2,'claude',1,1),
      (3,'Agent member t1',1,'claude',1,1)
  `)
  await target.client.query(`
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES
      (1,'repo-one','git','https://github.com/acme/one.git',1,1),
      (2,'repo-two','git','https://github.com/acme/two.git',1,1);
    UPDATE "teams" SET "agentIds"='[1,2,3]'::jsonb WHERE "id"=1
  `)
  await target.client.query(`
    INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES
      (1,1,'Task one','open','[1,3]'::jsonb,1,1,'developing',true,${u1},1,1),
      (2,2,'Task two','open','[2]'::jsonb,2,2,'developing',false,${u2},1,1)
  `)
  await target.client.query(`
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES
      (1,1,1,1,'active',1,1),
      (2,2,2,2,'active',1,1),
      (3,1,3,1,'active',1,1)
  `)
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.test',
    attachmentDir: join(root, 'attachments'),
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

async function humanRpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function agentRpc(method: string, params: unknown, computerToken: string, sessionId: number) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function daemonRpc(method: string, params: unknown, computerToken: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Computer ${computerToken}` },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function taskCredentialIds(taskId: number): Promise<number[]> {
  const row = await target.one<{ credentialIds: number[] }>(
    'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
    [taskId],
  )
  return (row?.credentialIds ?? []).map(Number)
}

describe('Agent 凭证权限（任务 43889）', () => {
  it('非特权 Agent 不继承超管 owner：受限库治理 403、list 不全量', async () => {
    // owner 是超管的普通 Agent（task2 未开特权）不能开启库凭证自动带上。
    const repoCred = await humanRpc('credential/create', { name: 'r2-cred', repoId: 2 }, tokenU2)
    expect(repoCred.response.status).toBe(200)
    const setAuto = await agentRpc(
      'repo/setCredentialAutoMaterialize',
      { repoId: 2, credentialId: repoCred.body.id, enabled: true },
      computerToken2,
      2,
    )
    expect(setAuto.response.status).toBe(403)
    expect(setAuto.body.code).toBe('PermissionDenied')

    // 超管 owner 的普通 Agent 的 list 不再返回他人的个人凭证。
    const otherPersonal = await humanRpc('credential/create', { name: 'u1-personal' }, tokenU1)
    expect(otherPersonal.response.status).toBe(200)
    const list = await agentRpc('credential/list', {}, computerToken2, 2)
    expect(list.response.status).toBe(200)
    expect(
      (list.body.items as Array<{ id: number }>).some((x) => x.id === otherPersonal.body.id),
    ).toBe(false)
  })

  it('特权 Agent 镜像负责人：受限库治理放行、list 仅负责人范围', async () => {
    const repoCred = await humanRpc('credential/create', { name: 'r1-cred', repoId: 1 }, tokenU1)
    expect(repoCred.response.status).toBe(200)
    const setAuto = await agentRpc(
      'repo/setCredentialAutoMaterialize',
      { repoId: 1, credentialId: repoCred.body.id, enabled: true },
      computerToken1,
      1,
    )
    expect(setAuto.response.status).toBe(200)

    // 特权 Agent 镜像 task1 负责人 u1（非超管）：看不到 u2 的个人凭证，只看得到负责人库凭证。
    const u2Personal = await humanRpc('credential/create', { name: 'u2-personal' }, tokenU2)
    const list = await agentRpc('credential/list', {}, computerToken1, 1)
    expect(list.response.status).toBe(200)
    expect(
      (list.body.items as Array<{ id: number }>).some((x) => x.id === u2Personal.body.id),
    ).toBe(false)
    expect((list.body.items as Array<{ id: number }>).some((x) => x.id === repoCred.body.id)).toBe(
      true,
    )
  })

  it('创建不需要特权：非特权 Agent 可建任务作用域凭证，当前任务内可 use/get/reveal', async () => {
    const created = await agentRpc(
      'credential/create',
      { name: 'task-secret', envText: 'TOKEN=1' },
      computerToken1,
      3,
    )
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      scope: 'task',
      taskId: 1,
      ownerUserId: null,
      ownerRepoId: null,
    })
    const id = created.body.id as number
    expect(await taskCredentialIds(1)).toContain(id)

    // 同任务另一个非特权 Agent：get / reveal 成功（声明集内）。
    const got = await agentRpc('credential/get', { id }, computerToken1, 1)
    expect(got.response.status).toBe(200)
    const revealed = await agentRpc('credential/reveal', { id }, computerToken1, 1)
    expect(revealed.response.status).toBe(200)
    expect(revealed.body.envText).toBe('TOKEN=1')

    // 使用（daemon 物化）成功。
    const use = await daemonRpc(
      'daemon/credential/materialize',
      { sessionId: 1, credentialId: id },
      computerToken1,
    )
    expect(use.response.status).toBe(200)
    expect(use.body.envText).toBe('TOKEN=1')

    // 其他任务的 Agent：get / use 均被拒。
    const crossGet = await agentRpc('credential/get', { id }, computerToken2, 2)
    expect(crossGet.response.status).toBe(403)
    const crossUse = await daemonRpc(
      'daemon/credential/materialize',
      { sessionId: 2, credentialId: id },
      computerToken2,
    )
    expect(crossUse.response.status).toBe(403)
  })

  it('Agent 带 repoId=当前任务库：建库级凭证并自动并入，任务内可用可看', async () => {
    const created = await agentRpc(
      'credential/create',
      { name: 'repo-secret', repoId: 1, envText: 'K=V' },
      computerToken1,
      3,
    )
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({ scope: 'repo', ownerRepoId: 1, ownerUserId: null })
    const id = created.body.id as number
    expect(await taskCredentialIds(1)).toContain(id)

    const revealed = await agentRpc('credential/reveal', { id }, computerToken1, 1)
    expect(revealed.response.status).toBe(200)
    expect(revealed.body.envText).toBe('K=V')
    const use = await daemonRpc(
      'daemon/credential/materialize',
      { sessionId: 1, credentialId: id },
      computerToken1,
    )
    expect(use.response.status).toBe(200)
  })

  it('Agent 跨代码库创建被拒；createTemporary 跨任务被拒', async () => {
    const crossRepo = await agentRpc(
      'credential/create',
      { name: 'cross-repo', repoId: 2 },
      computerToken1,
      3,
    )
    expect(crossRepo.response.status).toBe(403)
    expect(crossRepo.body.code).toBe('PermissionDenied')

    const crossTask = await agentRpc(
      'credential/createTemporary',
      { taskId: 2, name: 'tmp.env', content: 'A=1', contentEncoding: 'utf8' },
      computerToken1,
      3,
    )
    expect(crossTask.response.status).toBe(403)
    expect(crossTask.body.code).toBe('PermissionDenied')

    const ownTask = await agentRpc(
      'credential/createTemporary',
      { taskId: 1, name: 'tmp.env', content: 'A=1', contentEncoding: 'utf8' },
      computerToken1,
      3,
    )
    expect(ownTask.response.status).toBe(200)
    expect(await taskCredentialIds(1)).toContain(ownTask.body.credentialId)
  })

  it('Agent 在当前任务已关闭后不能再创建凭证', async () => {
    const closed = await humanRpc('task/close', { id: 1 }, tokenU1)
    expect(closed.response.status).toBe(200)
    const created = await agentRpc('credential/create', { name: 'late' }, computerToken1, 3)
    expect(created.response.status).toBe(409)
    expect(created.body.code).toBe('ObjectInUse')
  })

  it('owner 不可读任务所属库时，Agent 不能创建（任务作用域与库内两条路径）', async () => {
    // 把 repo1 迁到一个 user1 不在的团队：任务所属库不可读。
    await target.client.query(
      `INSERT INTO "users" ("id","email","displayName","status","passwordHash","createdAt","updatedAt") VALUES (99,'outsider@test','Outsider','active','x',1,1) ON CONFLICT DO NOTHING;
       INSERT INTO "teams" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (99,99,'outsider-team',1,1) ON CONFLICT DO NOTHING;
       UPDATE "repos" SET "teamId"=99 WHERE "id"=1;
       UPDATE "tasks" SET "teamId"=99 WHERE "repoId"=1;`,
    )

    const taskScoped = await agentRpc('credential/create', { name: 'no-access' }, computerToken1, 3)
    expect(taskScoped.response.status).toBe(403)
    expect(taskScoped.body.code).toBe('PermissionDenied')

    const repoTarget = await agentRpc(
      'credential/create',
      { name: 'no-access-repo', repoId: 1 },
      computerToken1,
      3,
    )
    expect(repoTarget.response.status).toBe(403)
    expect(repoTarget.body.code).toBe('PermissionDenied')
  })

  it('Agent 不允许删除凭证：credential/delete 只收 Human Bearer', async () => {
    const created = await agentRpc('credential/create', { name: 'deletable' }, computerToken1, 3)
    expect(created.response.status).toBe(200)
    const denied = await agentRpc('credential/delete', { id: created.body.id }, computerToken1, 3)
    expect(denied.response.status).toBe(401)
    expect(denied.body.code).toBe('CredentialAudienceMismatch')
  })

  it('Human 创建/查看行为不变（默认个人，带 repoId 为库级）', async () => {
    const personal = await humanRpc('credential/create', { name: 'human-personal' }, tokenU1)
    expect(personal.response.status).toBe(200)
    expect(personal.body).toMatchObject({ scope: 'personal', ownerUserId: u1 })
    expect(
      (await humanRpc('credential/get', { id: personal.body.id }, tokenU1)).response.status,
    ).toBe(200)
    const repo = await humanRpc('credential/create', { name: 'human-repo', repoId: 1 }, tokenU1)
    expect(repo.response.status).toBe(200)
    expect(repo.body).toMatchObject({ scope: 'repo', ownerRepoId: 1 })
  })
})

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

/**
 * 特权范围回归（任务 44058）：特权 = 任务负责人权限。
 * - 非超管负责人的特权 Agent 只到负责人本人范围（即使 Agent 的电脑 owner 是超管）。
 * - 开启特权限任务负责人本人（成员/Agent 一律拒绝）。
 * - 换负责人 / 换 executor 即关特权。
 * - 无负责人 fail-closed；memory/delete 同样镜像负责人范围。
 */

let root: string
let base: string
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let tokenU1: string
let tokenU2: string
let tokenU3: string
let u1: number
let u2: number
let u3: number

const c1Token = '1.' + 'A'.repeat(43)
const c2Token = '2.' + 'B'.repeat(43)
const c3Token = '3.' + 'C'.repeat(43)

async function userIdByLabel(label: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "email" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    [label + '-%'],
  )
  if (!row) throw new Error('missing user ' + label)
  return Number(row.id)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'privileged-scope-'))
  target = await openTestDatabase('privileged_scope')
  tokenU1 = await seedHumanSession(target.database, 'ps-u1', { isSuperAdmin: true })
  tokenU2 = await seedHumanSession(target.database, 'ps-u2')
  tokenU3 = await seedHumanSession(target.database, 'ps-u3')
  u1 = await userIdByLabel('ps-u1')
  u2 = await userIdByLabel('ps-u2')
  u3 = await userIdByLabel('ps-u3')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt") VALUES (1,$1,'C1',$4,1,1),(2,$2,'C2',$5,1,1),(3,$3,'C3',$6,1,1)`,
    [u1, u2, u3, c1Token, c2Token, c3Token],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  setTestDaemonEndpoint(2, 'http://127.0.0.1:1')
  setTestDaemonEndpoint(3, 'http://127.0.0.1:1')
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'A1',1,'claude',1,1),(2,'A2',2,'claude',1,1),(3,'A3',3,'claude',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "teams" ("id","ownerUserId","name","agentIds","createdAt","updatedAt") VALUES (2,$1,'repo-two-team','[3]'::jsonb,1,1) ON CONFLICT DO NOTHING`,
    [u3],
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES (1,'repo-one','git','https://github.com/acme/one.git',1,1,1),(2,'repo-two','git','https://github.com/acme/two.git',2,1,1)`,
  )
  await target.client.query(`UPDATE "teams" SET "agentIds"='[1,2,3]'::jsonb WHERE "id"=1`)
  await target.client.query(
    `INSERT INTO "teamMembers" ("teamId","userId","role","createdAt","updatedAt") VALUES (1,$1,'member',1,1),(1,$2,'member',1,1)`,
    [u2, u3],
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,'T1','open','[1]'::jsonb,1,1,'developing',false,$1,1,1),(2,1,'T2','open','[1]'::jsonb,1,1,'developing',false,$1,1,1),(3,1,'T3','open','[1]'::jsonb,1,1,'developing',false,$2,1,1),(5,2,'T5','open','[3]'::jsonb,3,3,'developing',false,$3,1,1)`,
    [u2, u1, u3],
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1),(2,2,1,1,'active',1,1),(3,3,1,1,'active',1,1),(5,5,3,3,'active',1,1)`,
  )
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
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function humanRpc(method: string, params: unknown, token: string) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(method: string, params: unknown, computer: string, sessionId: number) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Computer ' + computer,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function enterPrivilege(token: string, taskId = 1) {
  return humanRpc(
    'comment/create',
    { taskId, content: '开启特权', workflowAction: 'enter-privileged' },
    token,
  )
}

async function privilegedModeOf(taskId: number): Promise<boolean | undefined> {
  const row = await target.one<{ privilegedMode: boolean }>(
    'SELECT "privilegedMode" FROM "tasks" WHERE "id"=$1',
    [taskId],
  )
  return row?.privilegedMode
}

describe('特权镜像任务负责人', () => {
  it('非超管负责人的特权 Agent 只到负责人范围，即使 Agent 电脑 owner 是超管', async () => {
    const repoCred = await humanRpc(
      'credential/create',
      { name: 'r1', scope: 'team', teamId: 1 },
      tokenU2,
    )
    const u2Personal = await humanRpc(
      'credential/create',
      { name: 'u2-p', scope: 'personal' },
      tokenU2,
    )
    const u3Personal = await humanRpc(
      'credential/create',
      { name: 'u3-p', scope: 'personal' },
      tokenU3,
    )
    expect(repoCred.response.status).toBe(200)

    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(true)

    expect((await agentRpc('repo/get', { id: 1 }, c1Token, 1)).response.status).toBe(200)
    expect((await agentRpc('repo/get', { id: 2 }, c1Token, 1)).response.status).toBe(403)
    expect((await agentRpc('audit/list', {}, c1Token, 1)).response.status).toBe(403)
    expect(
      (await agentRpc('credential/get', { id: u2Personal.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
    expect(
      (await agentRpc('credential/get', { id: repoCred.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
    expect(
      (await agentRpc('credential/get', { id: u3Personal.body.id }, c1Token, 1)).response.status,
    ).toBe(403)
  })

  it('非负责人不能开启特权', async () => {
    const denied = await enterPrivilege(tokenU3)
    expect(denied.response.status).toBe(403)
    expect(await privilegedModeOf(1)).toBe(false)
  })

  it('Agent 不能开启特权（防止借已有特权洗白）', async () => {
    expect((await enterPrivilege(tokenU2, 1)).response.status).toBe(200)
    const denied = await agentRpc(
      'comment/create',
      { taskId: 2, content: '开启特权', workflowAction: 'enter-privileged' },
      c1Token,
      1,
    )
    expect(denied.response.status).toBe(403)
    expect(await privilegedModeOf(2)).toBe(false)
  })

  it('特权 executor 可经 comment/create 关闭特权', async () => {
    expect((await enterPrivilege(tokenU2, 1)).response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(true)

    const closed = await agentRpc(
      'comment/create',
      { taskId: 1, content: '关闭特权', workflowAction: 'exit-privileged' },
      c1Token,
      1,
    )
    expect(closed.response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(false)
  })

  it('换负责人即关特权', async () => {
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(true)
    const changed = await humanRpc('task/setOwner', { id: 1, userId: u1 }, tokenU3)
    expect(changed.response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(false)
    expect((await agentRpc('audit/list', {}, c1Token, 1)).response.status).toBe(403)
  })

  it('换 executor 即关特权', async () => {
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(true)
    const changed = await humanRpc(
      'comment/create',
      {
        taskId: 1,
        content: '',
        agentChanges: [
          { action: 'assign_agent', agentId: 3 },
          { action: 'assign_role', role: 'executor', toAgentId: 3 },
        ],
      },
      tokenU3,
    )
    expect(changed.response.status).toBe(200)
    expect(await privilegedModeOf(1)).toBe(false)
  })

  it('超管负责人的特权 Agent 按超管范围工作', async () => {
    const u3Personal = await humanRpc(
      'credential/create',
      { name: 'u3-p', scope: 'personal' },
      tokenU3,
    )
    expect((await enterPrivilege(tokenU1, 3)).response.status).toBe(200)
    expect((await agentRpc('repo/get', { id: 2 }, c1Token, 3)).response.status).toBe(200)
    expect((await agentRpc('audit/list', {}, c1Token, 3)).response.status).toBe(200)
    expect(
      (await agentRpc('credential/get', { id: u3Personal.body.id }, c1Token, 3)).response.status,
    ).toBe(200)
  })

  it('非超管特权 Agent 的库治理/凭证管理不回归，但审计仍拒绝', async () => {
    const repoCred = await humanRpc(
      'credential/create',
      { name: 'r1', scope: 'team', teamId: 1 },
      tokenU2,
    )
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    const setAuto = await agentRpc(
      'credential/update',
      { id: repoCred.body.id, autoMaterialize: true },
      c1Token,
      1,
    )
    expect(setAuto.response.status).toBe(200)
    const saved = await agentRpc(
      'credential/update',
      { id: repoCred.body.id, name: 'r1-renamed' },
      c1Token,
      1,
    )
    expect(saved.response.status).toBe(200)
    expect((await agentRpc('audit/list', {}, c1Token, 1)).response.status).toBe(403)
  })

  it('无负责人的任务不产生特权（fail-closed）', async () => {
    await target.client.query(
      `UPDATE "tasks" SET "ownerUserId"=NULL,"privilegedMode"=true,"workflowStage"='discussing' WHERE "id"=1`,
    )
    expect((await agentRpc('audit/list', {}, c1Token, 1)).response.status).toBe(403)
    const boss = await agentRpc(
      'comment/create',
      { taskId: 1, content: 'x', workflowAction: 'confirm' },
      c1Token,
      1,
    )
    expect(boss.response.status).toBe(403)
  })

  it('特权 Agent 删除记忆也镜像负责人范围', async () => {
    expect(
      (await humanRpc('comment/create', { taskId: 1, content: '喜欢简洁' }, tokenU2)).response
        .status,
    ).toBe(200)
    const event1 = await target.one<{ id: number }>(
      'SELECT "id" FROM "taskEvents" WHERE "taskId"=1 ORDER BY "id" DESC LIMIT 1',
    )
    if (!event1) throw new Error('missing event1')
    const mem1 = await agentRpc(
      'memory/record',
      {
        eventId: event1.id,
        content: '喜欢简洁',
        sourceText: '喜欢简洁',
        background: '沟通偏好',
        exposition: '保持简洁',
        scope: 'user',
      },
      c1Token,
      1,
    )
    expect(mem1.response.status).toBe(200)

    expect(
      (await humanRpc('comment/create', { taskId: 5, content: '喜欢详细' }, tokenU3)).response
        .status,
    ).toBe(200)
    const event2 = await target.one<{ id: number }>(
      'SELECT "id" FROM "taskEvents" WHERE "taskId"=5 ORDER BY "id" DESC LIMIT 1',
    )
    if (!event2) throw new Error('missing event2')
    const mem2 = await agentRpc(
      'memory/record',
      {
        eventId: event2.id,
        content: '喜欢详细',
        sourceText: '喜欢详细',
        background: '沟通偏好',
        exposition: '保持详细',
        scope: 'user',
      },
      c3Token,
      5,
    )
    expect(mem2.response.status).toBe(200)

    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(
      (await agentRpc('memory/delete', { id: mem1.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
    expect(
      (await agentRpc('memory/delete', { id: mem2.body.id }, c1Token, 1)).response.status,
    ).toBe(403)
  })
})

describe('凭证删除权限', () => {
  it('非特权 Agent 删除团队凭证返回 403 PermissionDenied，且凭证未删除', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-denied', scope: 'team', teamId: 1 },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    const denied = await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const row = await target.one<{ deletedAt: number | null }>(
      'SELECT "deletedAt" FROM "credentials" WHERE "id"=$1',
      [cred.body.id],
    )
    expect(row?.deletedAt).toBeNull()
  })

  it('开特权后删除团队凭证：200，软删并清空密文', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-team', scope: 'team', teamId: 1, envText: 'TOKEN=1' },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    const ok = await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)
    expect(ok.response.status).toBe(200)
    expect(ok.body).toEqual({ deleted: true })
    const row = await target.one<{ deletedAt: number | null; envText: string | null }>(
      'SELECT "deletedAt","envText" FROM "credentials" WHERE "id"=$1',
      [cred.body.id],
    )
    expect(Number(row?.deletedAt)).toBeGreaterThan(0)
    expect(row?.envText).toBe('')
  })

  it('开特权后删除负责人个人凭证：200', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-u2-personal', scope: 'personal' },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(
      (await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
  })

  it('开特权后删除他人个人凭证（负责人非超管）：403', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-u3-personal', scope: 'personal' },
      tokenU3,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    const denied = await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)
    expect(denied.response.status).toBe(403)
  })

  it('开特权后删除本任务的任务级凭证：200', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-task-1', scope: 'task', taskId: 1 },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(
      (await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
  })

  it('开特权后删除同团队其他任务的任务级凭证：200（跨任务清理）', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-task-2', scope: 'task', taskId: 2 },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU2)).response.status).toBe(200)
    expect(
      (await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)).response.status,
    ).toBe(200)
  })

  it('非特权 Agent 删除本任务的任务级凭证：仍 403', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-task-denied', scope: 'task', taskId: 1 },
      tokenU2,
    )
    expect(cred.response.status).toBe(200)
    const denied = await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 1)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })

  it('超管负责人的特权 Agent 删除他人个人凭证：200（镜像超管范围）', async () => {
    const cred = await humanRpc(
      'credential/create',
      { name: 'delete-u3-by-superadmin', scope: 'personal' },
      tokenU3,
    )
    expect(cred.response.status).toBe(200)
    expect((await enterPrivilege(tokenU1, 3)).response.status).toBe(200)
    expect(
      (await agentRpc('credential/delete', { id: cred.body.id }, c1Token, 3)).response.status,
    ).toBe(200)
  })
})

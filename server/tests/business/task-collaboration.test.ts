import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let db: ServerDatabase
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let userA: { id: number; token: string }
let userB: { id: number; token: string }
let computerTokenA: string
let computerTokenB: string

function computerToken(computerId: number, byte: number): string {
  return `${computerId}.${Buffer.alloc(32, byte).toString('base64url')}`
}

async function userIdByLabel(label: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    [`${label}-%`],
  )
  if (!row) throw new Error(`missing user ${label}`)
  return Number(row.id)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-collab-'))
  target = await openTestDatabase('task_collab')
  db = target.database
  const tokenA = await seedHumanSession(db, 'collab-a')
  const tokenB = await seedHumanSession(db, 'collab-b')
  const idA = await userIdByLabel('collab-a')
  const idB = await userIdByLabel('collab-b')
  userA = { id: idA, token: tokenA }
  userB = { id: idB, token: tokenB }
  computerTokenA = computerToken(1, 0xa1)
  computerTokenB = computerToken(2, 0xb2)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1),(2,$4,$5,$6,1,1)',
    [
      idA,
      'Computer A',
      computerTokenHash(computerTokenA),
      idB,
      'Computer B',
      computerTokenHash(computerTokenB),
    ],
  )
  await target.client.query(
    'INSERT INTO "agents" ("id","computerId","name","runtimeType","createdAt","updatedAt") VALUES (1,1,$1,$4,1,1),(2,2,$2,$4,1,1),(3,2,$3,$4,1,1)',
    ['Agent A', 'Agent B1', 'Agent B2', 'claude'],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  const router = createRouter()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpcAs(token: string, method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(computer: string, sessionId: number, method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computer}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepoAs(token: string, name: string): Promise<number> {
  const me = await rpcAs(token, 'auth/me', {})
  const userId = Number((me.body as { user?: { id?: number } }).user?.id)
  const teams = await rpcAs(token, 'team/list', {})
  const teamId = Number(
    (teams.body.items as Array<{ id: number; ownerUserId: number }>).find(
      (team) => Number(team.ownerUserId) === userId,
    )?.id ?? 1,
  )
  const created = await rpcAs(token, 'repo/create', {
    teamId,
    name,
    repoType: 'git',
    gitUrl: `git@example/${name}.git`,
  })
  return Number(created.body.id)
}

/** userB 需要读/操作 userA 的库时，先由负责人把 B 加为成员（43700 起非成员读被拒）。 */
async function shareRepoWithB(repoId: number): Promise<void> {
  const repo = await rpcAs(userA.token, 'repo/get', { id: repoId })
  const teamId = Number(repo.body.teamId)
  const added = await rpcAs(userA.token, 'team/addMember', { teamId, userId: userB.id })
  if (added.response.status !== 200)
    throw new Error(
      `team/addMember failed: ${added.response.status} ${JSON.stringify(added.body)} teamId=${teamId}`,
    )
}

async function createTaskAs(
  token: string,
  repoId: number,
  title: string,
  description?: string,
): Promise<Record<string, unknown>> {
  const created = await rpcAs(token, 'task/create', {
    repoId,
    title,
    ...(description === undefined ? {} : { description }),
  })
  return created.body
}

function mentionUser(id: number, label: string): string {
  return `[@${label}](mention://user/${id})`
}

function mentionAgent(id: number, label: string): string {
  return `[@${label}](mention://agent/${id})`
}

/** 直接插一个 Human（不经 RPC），用于非成员 / 超管 / 停用目标。 */
async function insertUser(
  label: string,
  options: { status?: 'active' | 'disabled'; isSuperAdmin?: boolean } = {},
): Promise<number> {
  const [row] = await target.query<{ id: number }>(
    'INSERT INTO "users" ("account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,1,1) RETURNING "id"',
    [
      label + '-' + Math.random().toString(36).slice(2) + '@test',
      label,
      options.status ?? 'active',
      'test-only',
      options.isSuperAdmin ?? false,
    ],
  )
  if (!row) throw new Error(`insertUser failed: ${label}`)
  return Number(row.id)
}

describe('task collaboration (S1)', () => {
  it('records creator, description mention owner, and clears the mention badge on read', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-basic')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Collab', mentionUser(userB.id, 'B'))
    expect(Number(task.ownerUserId)).toBe(userB.id)
    expect(Number(task.createdByUserId)).toBe(userA.id)

    const asB = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(asB.body.watching).toBe(true)
    expect(asB.body.mentioned).toBe(true)
    expect(Number(asB.body.lastMentionEventId)).toBeGreaterThan(0)

    const asA = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(asA.body.watching).toBe(true)
    expect(asA.body.mentioned).toBe(false)

    await rpcAs(userB.token, 'task/markReadThrough', {
      taskId: task.id,
      eventId: Number(asB.body.lastEventId),
    })
    const after = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(after.body.mentioned).toBe(false)
  })

  it('re-follows a mentioned human and prefers a human owner over the agent fallback', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-owner')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Owner')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionUser(userB.id, 'B'),
    })
    const ownerView = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(ownerView.body.ownerUserId)).toBe(userB.id)
    // task/get 平铺补名称：owner/creator 的 ID + displayName
    expect(typeof ownerView.body.ownerDisplayName).toBe('string')
    expect((ownerView.body.ownerDisplayName as string).length).toBeGreaterThan(0)
    expect(typeof ownerView.body.creatorDisplayName).toBe('string')
    expect((ownerView.body.creatorDisplayName as string).length).toBeGreaterThan(0)

    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: false })
    expect((await rpcAs(userB.token, 'task/get', { id: task.id })).body.watching).toBe(false)

    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionUser(userB.id, 'B'),
    })
    expect((await rpcAs(userB.token, 'task/get', { id: task.id })).body.watching).toBe(true)

    const agentTask = await createTaskAs(userA.token, repoId, 'Agent owner')
    await rpcAs(userA.token, 'comment/create', {
      taskId: agentTask.id,
      content: mentionAgent(1, 'Agent A'),
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(
      Number((await rpcAs(userA.token, 'task/get', { id: agentTask.id })).body.ownerUserId),
    ).toBe(userA.id)
  })

  it('enforces the agent mention candidate set', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agents')
    await shareRepoWithB(repoId)
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[2]', repoId],
    )
    clearRepoVisibilityCache()
    const task = await createTaskAs(userA.token, repoId, 'Agents')

    const owned = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(1, 'Agent A'),
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(owned.response.status).toBe(200)
    const repoAgent = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(2, 'Agent B1'),
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(repoAgent.response.status).toBe(200)

    const denied = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(3, 'Agent B2'),
      agentChanges: [{ action: 'assign_agent', agentId: 3 }],
    })
    expect(denied.response.status).toBe(409)
    expect(denied.body.code).toBe('AgentNotAvailable')

    // 不存在的 Agent 仍按历史行为忽略，不阻断评论。
    const missing = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(999, 'Ghost'),
      agentChanges: [{ action: 'assign_agent', agentId: 999 }],
    })
    expect(missing.response.status).toBe(404)

    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toEqual([1, 2])
  })

  it('人类评论正文 @ Agent 但不带 agentChanges 时只当引用，不分配成员', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-human-mention-noop')
    const task = await createTaskAs(userA.token, repoId, 'Human mention only')
    const res = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(1, 'Agent A'),
    })
    expect(res.response.status).toBe(200)
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toEqual([])
    expect(view.body.executorAgentId).toBeNull()
  })

  it('task/create 忽略 credentialIds 与 task/update 忽略 agentChanges', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-unknown-fields')
    const created = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Unknown fields',
      credentialIds: [999],
    })
    expect(created.response.status).toBe(200)
    const taskId = Number(created.body.id)
    const [row] = await target.query<{ credentialIds: number[]; agentIds: number[] }>(
      'SELECT "credentialIds","agentIds" FROM "tasks" WHERE "id"=$1',
      [taskId],
    )
    expect(row?.credentialIds).toEqual([])
    expect(row?.agentIds).toEqual([])

    const updated = await rpcAs(userA.token, 'task/update', {
      id: taskId,
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(updated.response.status).toBe(200)
    expect(updated.body.agentIds ?? []).toEqual([])
  })

  it('Agent 在评论里 @ 非成员不分配成员', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-mention')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Agent mention')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    const commented = await agentRpc(computerTokenA, session.id, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(2, 'Agent B1'),
    })
    expect(commented.response.status).toBe(200)
    expect(commented.body.agentChanges).toBeUndefined()

    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toEqual([1])
    expect(Number(view.body.executorAgentId)).toBe(1)
  })

  it('Agent 用 --executor / --reviewer 指定非成员时自动加入并设负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-role')
    await shareRepoWithB(repoId)
    const repoView = await rpcAs(userA.token, 'repo/get', { id: repoId })
    expect(
      (
        await rpcAs(userB.token, 'team/addAgent', {
          teamId: Number(repoView.body.teamId),
          agentId: 2,
        })
      ).response.status,
    ).toBe(200)
    const parent = await createTaskAs(userA.token, repoId, 'Role parent')
    await rpcAs(userA.token, 'comment/create', {
      taskId: parent.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [parent.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    const child = await createTaskAs(userA.token, repoId, 'Role child')
    const added = await agentRpc(computerTokenA, session.id, 'comment/create', {
      taskId: child.id,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })
    expect(added.response.status).toBe(200)
    expect(added.body.agentChanges).toEqual(
      expect.arrayContaining([
        { action: 'assign_agent', agentId: 2 },
        { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 2 },
      ]),
    )

    const view = await rpcAs(userA.token, 'task/get', { id: child.id })
    expect(view.body.agentIds).toEqual([2])
    expect(Number(view.body.executorAgentId)).toBe(2)
    expect(Number(view.body.reviewerAgentId)).toBe(2)
    // Agent 分配 Agent：负责人为空时自动补上（来源任务负责人 userA）。
    expect(Number(view.body.ownerUserId)).toBe(userA.id)
  })

  it('Agent 用 --executor 指定已暂停成员时恢复并设角色', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-role-resume')
    await shareRepoWithB(repoId)
    const repoView = await rpcAs(userA.token, 'repo/get', { id: repoId })
    expect(
      (
        await rpcAs(userB.token, 'team/addAgent', {
          teamId: Number(repoView.body.teamId),
          agentId: 2,
        })
      ).response.status,
    ).toBe(200)
    const parent = await createTaskAs(userA.token, repoId, 'Resume parent')
    await rpcAs(userA.token, 'comment/create', {
      taskId: parent.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [parent.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    const child = await createTaskAs(userA.token, repoId, 'Resume child')
    await rpcAs(userA.token, 'comment/create', {
      taskId: child.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    await rpcAs(userA.token, 'comment/create', {
      taskId: child.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 2 }],
    })

    const resumed = await agentRpc(computerTokenA, session.id, 'comment/create', {
      taskId: child.id,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })
    expect(resumed.response.status).toBe(200)
    expect(resumed.body.agentChanges).toEqual(
      expect.arrayContaining([
        { action: 'resume_agent', agentId: 2, fromStatus: 'paused', toStatus: 'active' },
      ]),
    )

    const view = await rpcAs(userA.token, 'task/get', { id: child.id })
    expect(view.body.agentIds).toEqual([2])
    expect(view.body.pausedAgentIds).toEqual([])
    expect(Number(view.body.executorAgentId)).toBe(2)
  })

  it('Agent 在评论里 @ 用户不改任务负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-mention-user')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Agent mention user')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')
    // 造出「有成员但负责人为空」的任务；进行中任务不能通过 API 清空负责人。
    await target.client.query('UPDATE "tasks" SET "ownerUserId"=NULL WHERE "id"=$1', [task.id])

    const commented = await agentRpc(computerTokenA, session.id, 'comment/create', {
      taskId: task.id,
      content: mentionUser(userB.id, 'B'),
    })
    expect(commented.response.status).toBe(200)

    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.ownerUserId).toBeNull()
  })

  it('用户 @ 与 --executor 指向同一 Agent 时只补一次成员变更', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-role-dedupe')
    await shareRepoWithB(repoId)
    const repoView = await rpcAs(userA.token, 'repo/get', { id: repoId })
    expect(
      (
        await rpcAs(userB.token, 'team/addAgent', {
          teamId: Number(repoView.body.teamId),
          agentId: 2,
        })
      ).response.status,
    ).toBe(200)
    const task = await createTaskAs(userA.token, repoId, 'Dedupe role mention')

    const commented = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(2, 'Agent B1'),
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })
    expect(commented.response.status).toBe(200)
    const changes = commented.body.agentChanges as Array<{ action: string; agentId?: number }>
    expect(changes.filter((change) => change.action === 'assign_agent')).toHaveLength(1)
    expect(changes.filter((change) => change.action === 'assign_agent')[0]).toMatchObject({
      agentId: 2,
    })

    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toEqual([2])
    expect(Number(view.body.executorAgentId)).toBe(2)
  })

  it('Agent 创建任务时描述 @ 用户不设负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-create-owner')
    await shareRepoWithB(repoId)
    const parent = await createTaskAs(userA.token, repoId, 'Create parent')
    await rpcAs(userA.token, 'comment/create', {
      taskId: parent.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [parent.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')
    const parentView = await rpcAs(userA.token, 'task/get', { id: parent.id })
    const createdEventId = Number(parentView.body.createdEventId)

    const created = await agentRpc(computerTokenA, session.id, 'task/create', {
      repoId,
      title: 'Created by Agent',
      description: mentionUser(userB.id, 'B'),
      sourceEventId: createdEventId,
    })
    expect(created.response.status).toBe(200)
    expect(created.body.ownerUserId).toBeNull()
  })

  it('task/get exposes agent/credential/repo/related/source/child views', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-views')
    const referencedRepoId = await createRepoAs(userA.token, 'collab-ref')
    await shareRepoWithB(repoId)
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[2]', repoId],
    )
    clearRepoVisibilityCache()

    const parent = await createTaskAs(userA.token, repoId, 'Source parent')
    const task = await createTaskAs(userA.token, repoId, 'Views')
    const related = await createTaskAs(userA.token, repoId, 'Related')
    const child = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Child of views',
      parentTaskId: task.id,
    })
    expect(child.response.status).toBe(200)

    await target.client.query(
      'UPDATE "tasks" SET "sourceEventId"=$1,"relatedIds"=$2::jsonb,"referencedRepoIds"=$3::jsonb WHERE "id"=$4',
      [
        parent.lastEventId,
        JSON.stringify([related.id]),
        JSON.stringify([referencedRepoId]),
        task.id,
      ],
    )

    const assigned = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        { action: 'assign_agent', agentId: 2 },
      ],
    })
    expect(assigned.response.status).toBe(200)
    const paused = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 2 }],
    })
    expect(paused.response.status).toBe(200)
    const roles = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [
        { action: 'assign_role', role: 'executor', toAgentId: 1 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 1 },
      ],
    })
    expect(roles.response.status).toBe(200)

    const temporary = await rpcAs(userA.token, 'credential/createTemporary', {
      taskId: task.id,
      name: '临时证书',
      content: Buffer.from('certificate-bytes', 'utf8').toString('base64'),
      contentEncoding: 'base64',
    })
    expect(temporary.response.status).toBe(200)

    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.response.status).toBe(200)
    expect(view.body.agents).toEqual([
      { id: 1, name: 'Agent A', status: 'active', roles: ['executor', 'reviewer'] },
      { id: 2, name: 'Agent B1', status: 'paused', roles: [] },
    ])
    expect(view.body.credentials).toEqual([{ id: temporary.body.credentialId, name: '临时证书' }])
    expect(view.body.referencedRepos).toEqual([{ id: referencedRepoId, name: 'collab-ref' }])
    expect(view.body.relatedTasks).toEqual([{ id: related.id, title: 'Related' }])
    expect(view.body.sourceTaskId).toBe(parent.id)
    expect(view.body.childTasks).toEqual([{ id: child.body.id, title: 'Child of views' }])
    // raw fields stay on the API for Webapp consumers.
    expect(view.body.agentIds).toEqual([1])
    expect(view.body.pausedAgentIds).toEqual([2])
    expect(view.body.credentialIds).toContain(temporary.body.credentialId)
  })

  it('sets and clears the owner and enforces repo read access', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-set-owner')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Set owner')

    const set = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: userB.id })
    expect(set.response.status).toBe(200)
    expect(Number(set.body.ownerUserId)).toBe(userB.id)
    expect((await rpcAs(userB.token, 'task/get', { id: task.id })).body.watching).toBe(true)

    const cleared = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: null })
    expect(cleared.response.status).toBe(200)
    expect(cleared.body.ownerUserId).toBeNull()

    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    // 进行中（有 Agent）禁止移除负责人：只能转交
    const clearedWithAgent = await rpcAs(userA.token, 'task/setOwner', {
      id: task.id,
      userId: null,
    })
    expect(clearedWithAgent.response.status).toBe(400)
    expect(clearedWithAgent.body.code).toBe('InvalidParams')
    expect(Number((await rpcAs(userA.token, 'task/get', { id: task.id })).body.ownerUserId)).toBe(
      userA.id,
    )

    const notFound = await rpcAs(userA.token, 'task/setOwner', { id: 999999, userId: userB.id })
    expect(notFound.response.status).toBe(404)

    const privateRepo = await createRepoAs(userB.token, 'collab-private')
    const privateTask = await createTaskAs(userB.token, privateRepo, 'Private')
    const denied = await rpcAs(userA.token, 'task/setOwner', {
      id: privateTask.id,
      userId: userA.id,
    })
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })

  it('isolates per-user pin and watch state', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-pin')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Pin')

    const pinned = await rpcAs(userA.token, 'task/setPinned', { id: task.id, pinned: true })
    const pinnedAt = pinned.body.pinnedAt
    expect(typeof pinnedAt).toBe('number')
    expect(Object.keys(pinned.body).sort()).toEqual([
      'id',
      'ownerUserId',
      'pinnedAt',
      'repoId',
      'repoName',
      'title',
      'watching',
    ])
    expect((await rpcAs(userB.token, 'task/get', { id: task.id })).body.pinnedAt).toBeNull()
    expect((await rpcAs(userA.token, 'task/get', { id: task.id })).body.pinnedAt).toBe(pinnedAt)

    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: true })
    expect((await rpcAs(userB.token, 'task/get', { id: task.id })).body.watching).toBe(true)
    expect((await rpcAs(userA.token, 'task/get', { id: task.id })).body.watching).toBe(true)
  })

  it('returns only the minimal projection from pin and watch on unreadable tasks', async () => {
    const privateRepo = await createRepoAs(userB.token, 'collab-pin-private')
    const task = await createTaskAs(userB.token, privateRepo, 'Private Pin', '客户机密描述')
    expect((await rpcAs(userA.token, 'task/get', { id: task.id })).response.status).toBe(403)

    const pinned = await rpcAs(userA.token, 'task/setPinned', { id: task.id, pinned: true })
    expect(pinned.response.status).toBe(200)
    expect(pinned.body).toEqual({
      id: task.id,
      title: 'Private Pin',
      repoId: privateRepo,
      repoName: 'collab-pin-private',
      ownerUserId: task.ownerUserId,
      pinnedAt: expect.any(Number),
      watching: false,
    })

    const watched = await rpcAs(userA.token, 'task/setWatching', { id: task.id, watching: true })
    expect(watched.response.status).toBe(200)
    expect(watched.body).toEqual({ ...pinned.body, watching: true })

    // 写自己的偏好不授予任务读权限；成员仍能通过 task/get 读描述。
    expect((await rpcAs(userA.token, 'task/get', { id: task.id })).response.status).toBe(403)
    const ownerView = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(ownerView.body.description).toBe('客户机密描述')
  })

  it('clears every user pin when the task is closed while keeping watching', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-close-pin')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Close Pin')
    await rpcAs(userA.token, 'task/setPinned', { id: task.id, pinned: true })
    await rpcAs(userB.token, 'task/setPinned', { id: task.id, pinned: true })
    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: true })

    await rpcAs(userA.token, 'task/close', { id: task.id })

    const closedA = await rpcAs(userA.token, 'task/get', { id: task.id })
    const closedB = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(closedA.body).toMatchObject({ status: 'closed', pinnedAt: null })
    expect(closedB.body).toMatchObject({ status: 'closed', pinnedAt: null })
    expect(closedB.body.watching).toBe(true)
  })

  it('task/close returns the caller per-user snapshot (watching kept, pinned cleared)', async () => {
    const repoId = await createRepoAs(userA.token, 'close-snapshot')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Close Snapshot')
    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: true })
    const pinned = await rpcAs(userB.token, 'task/setPinned', { id: task.id, pinned: true })
    expect(pinned.body.pinnedAt).not.toBeNull()

    const closed = await rpcAs(userB.token, 'task/close', { id: task.id })
    expect(closed.body).toMatchObject({ status: 'closed', watching: true, pinnedAt: null })

    // 服务端读接口与关闭响应一致
    const view = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(view.body).toMatchObject({ watching: true, pinnedAt: null })
  })

  it('task/reopen returns the caller per-user snapshot', async () => {
    const repoId = await createRepoAs(userA.token, 'reopen-snapshot')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Reopen Snapshot')
    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: true })
    await rpcAs(userB.token, 'task/close', { id: task.id })

    const reopened = await rpcAs(userB.token, 'task/reopen', { id: task.id })
    expect(reopened.body).toMatchObject({ status: 'open', watching: true, pinnedAt: null })
  })

  it('task/create response carries the creator per-user snapshot', async () => {
    const repoId = await createRepoAs(userA.token, 'create-snapshot')
    const created = await rpcAs(userA.token, 'task/create', { repoId, title: 'Create Snapshot' })
    expect(created.body).toMatchObject({ watching: true, pinnedAt: null })
  })

  it('task/update and task/setAutoFollowUp keep watching in their responses', async () => {
    const repoId = await createRepoAs(userA.token, 'write-snapshot')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Write Snapshot')
    await rpcAs(userB.token, 'task/setWatching', { id: task.id, watching: true })

    const updated = await rpcAs(userB.token, 'task/update', { id: task.id, title: 'Renamed' })
    expect(updated.body).toMatchObject({ title: 'Renamed', watching: true })

    // 开启自动跟进只认负责人：先把 B 设为负责人，再验证响应仍带调用方的 watching。
    await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: userB.id })
    const auto = await rpcAs(userB.token, 'task/setAutoFollowUp', { id: task.id, enabled: true })
    expect(auto.body).toMatchObject({ autoFollowUpEnabled: true, watching: true })
  })

  it('rejects enabling auto follow-up on done or closed tasks', async () => {
    const repoId = await createRepoAs(userA.token, 'auto-follow-up-terminal')

    const done = await createTaskAs(userA.token, repoId, 'Done Task')
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='done' WHERE "id"=$1`, [
      Number(done.id),
    ])
    const rejectedDone = await rpcAs(userA.token, 'task/setAutoFollowUp', {
      id: done.id,
      enabled: true,
    })
    expect(rejectedDone.response.status).toBe(400)

    const closed = await createTaskAs(userA.token, repoId, 'Closed Task')
    await rpcAs(userA.token, 'task/close', { id: closed.id })
    const rejectedClosed = await rpcAs(userA.token, 'task/setAutoFollowUp', {
      id: closed.id,
      enabled: true,
    })
    expect(rejectedClosed.response.status).toBe(400)

    // 关闭动作在终态仍允许，保证幂等与可回退。
    const noop = await rpcAs(userA.token, 'task/setAutoFollowUp', {
      id: closed.id,
      enabled: false,
    })
    expect(noop.response.status).toBe(200)
    expect(noop.body.autoFollowUpEnabled).toBe(false)
  })

  it('reopening a done task returns it to discussing so auto follow-up can be enabled', async () => {
    const repoId = await createRepoAs(userA.token, 'auto-follow-up-reopen')

    const done = await createTaskAs(userA.token, repoId, 'Done Reopen')
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='done' WHERE "id"=$1`, [
      Number(done.id),
    ])
    await rpcAs(userA.token, 'task/close', { id: done.id })
    const reopened = await rpcAs(userA.token, 'task/reopen', { id: done.id })
    expect(reopened.response.status).toBe(200)
    expect(reopened.body).toMatchObject({ status: 'open', workflowStage: 'discussing' })

    const enabled = await rpcAs(userA.token, 'task/setAutoFollowUp', {
      id: done.id,
      enabled: true,
    })
    expect(enabled.response.status).toBe(200)
    expect(enabled.body.autoFollowUpEnabled).toBe(true)

    // 非终态关闭后重开保留原阶段，不误重置。
    const developing = await createTaskAs(userA.token, repoId, 'Developing Reopen')
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='developing' WHERE "id"=$1`, [
      Number(developing.id),
    ])
    await rpcAs(userA.token, 'task/close', { id: developing.id })
    const kept = await rpcAs(userA.token, 'task/reopen', { id: developing.id })
    expect(kept.body).toMatchObject({ status: 'open', workflowStage: 'developing' })
  })

  it('task/trigger and task/update keep watching in their responses', async () => {
    const repoId = await createRepoAs(userA.token, 'trigger-snapshot')
    const targetRepoId = await createRepoAs(userA.token, 'change-target')
    await shareRepoWithB(repoId)
    await shareRepoWithB(targetRepoId)

    const recurring = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Recurring Snapshot',
      isRecurring: true,
      recurringAgentIds: [1],
    })
    await rpcAs(userB.token, 'task/setWatching', { id: recurring.body.id, watching: true })
    const triggered = await rpcAs(userB.token, 'task/trigger', { id: recurring.body.id })
    expect(triggered.body).toMatchObject({ watching: true })

    const plain = await createTaskAs(userB.token, repoId, 'Change Repo Snapshot')
    // 同库 no-op 也要拼 per-user 快照
    const same = await rpcAs(userB.token, 'task/update', { id: plain.id, repoId })
    expect(same.body).toMatchObject({ watching: true })

    const moved = await rpcAs(userB.token, 'task/update', { id: plain.id, repoId: targetRepoId })
    expect(moved.body).toMatchObject({ repoId: targetRepoId, watching: true })
  })

  it('rejects task/close from an ordinary Agent principal', async () => {
    const repoId = await createRepoAs(userA.token, 'agent-close')
    const task = await createTaskAs(userA.token, repoId, 'Agent Close')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    // 普通 Agent（含该任务 executor）不能关任务；只有 Human 成员/父 executor/特权/超管可关。
    const closed = await agentRpc(computerTokenA, session.id, 'task/close', { id: task.id })
    expect(closed.response.status).toBe(403)
    expect(closed.body.code).toBe('PermissionDenied')
  })

  it('mine is the union of created, owned and watching', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-mine')
    await shareRepoWithB(repoId)
    const created = await createTaskAs(userA.token, repoId, 'Created by A')

    const owned = await createTaskAs(userB.token, repoId, 'Owned by A')
    await rpcAs(userB.token, 'task/setOwner', { id: owned.id, userId: userA.id })

    const watched = await createTaskAs(userB.token, repoId, 'Watched by A')
    await rpcAs(userB.token, 'comment/create', {
      taskId: watched.id,
      content: mentionUser(userA.id, 'A'),
    })

    const unrelated = await createTaskAs(userB.token, repoId, 'Unrelated')

    const page = await rpcAs(userA.token, 'task/list', { filter: 'mine' })
    const ids = (page.body.items as Array<{ id: number }>).map((item) => Number(item.id))
    expect(ids).toContain(Number(created.id))
    expect(ids).toContain(Number(owned.id))
    expect(ids).toContain(Number(watched.id))
    expect(ids).not.toContain(Number(unrelated.id))
  })

  it('reads the task owner preference for an in-task Agent and lets an Agent set the owner', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Agent call')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    const view = await agentRpc(computerTokenA, session.id, 'task/get', { id: task.id })
    expect(view.response.status).toBe(200)
    expect(view.body.pinnedAt).toBeNull()
    expect(view.body.watching).toBe(true)
    expect(view.body).not.toHaveProperty('lastReadEventId')
    expect(view.body).not.toHaveProperty('lastReadEventAt')
    expect(view.body).not.toHaveProperty('lastMentionEventId')
    expect(view.body).not.toHaveProperty('mentioned')
    expect(Number(view.body.ownerUserId)).toBe(userA.id)

    const agentSet = await agentRpc(computerTokenA, session.id, 'task/setOwner', {
      id: task.id,
      userId: userB.id,
    })
    expect(agentSet.response.status).toBe(200)
    expect(Number(agentSet.body.ownerUserId)).toBe(userB.id)
  })

  it('lets the task executor pin/watch the task owner preference across computers', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-agent-preference')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'Agent preference')
    await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: userA.id })
    const repoView = await rpcAs(userA.token, 'repo/get', { id: repoId })
    const teamAgent = await rpcAs(userB.token, 'team/addAgent', {
      teamId: Number(repoView.body.teamId),
      agentId: 2,
    })
    expect(teamAgent.response.status).toBe(200)
    const teamAgent3 = await rpcAs(userB.token, 'team/addAgent', {
      teamId: Number(repoView.body.teamId),
      agentId: 3,
    })
    expect(teamAgent3.response.status).toBe(200)

    // Agent 2 在电脑 B（owner userB）；任务负责人是 userA。
    for (const change of [
      { action: 'assign_agent', agentId: 2 },
      { action: 'assign_role', role: 'executor', toAgentId: 2 },
      { action: 'assign_agent', agentId: 1 },
      { action: 'assign_role', role: 'reviewer', toAgentId: 1 },
    ] as const) {
      const res = await rpcAs(userA.token, 'comment/create', {
        taskId: task.id,
        content: '',
        agentChanges: [change],
      })
      expect(res.response.status).toBe(200)
    }

    const session2 = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=2 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session2) throw new Error('expected an active session for agent 2')
    const session1 = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [task.id, 'active'],
    )
    if (!session1) throw new Error('expected an active session for agent 1')

    const events: Array<{ type: string; taskId?: number }> = []
    const unsubscribe = deps.globalEvents.subscribe((event) => events.push(event))
    events.length = 0
    const pinned = await agentRpc(computerTokenB, session2.id, 'task/setPinned', {
      id: task.id,
      pinned: true,
    })
    expect(pinned.response.status).toBe(200)
    expect(Number(pinned.body.pinnedAt)).toBeGreaterThan(0)
    expect(
      events.some((e) => e.type === 'task.updated' && Number(e.taskId) === Number(task.id)),
    ).toBe(true)
    events.length = 0
    const watchedNoop = await agentRpc(computerTokenB, session2.id, 'task/setWatching', {
      id: task.id,
      watching: true,
    })
    expect(watchedNoop.response.status).toBe(200)
    expect(watchedNoop.body.watching).toBe(true)
    expect(events).toHaveLength(0)
    events.length = 0
    const watchedOff = await agentRpc(computerTokenB, session2.id, 'task/setWatching', {
      id: task.id,
      watching: false,
    })
    expect(watchedOff.response.status).toBe(200)
    expect(watchedOff.body.watching).toBe(false)
    expect(
      events.some((e) => e.type === 'task.updated' && Number(e.taskId) === Number(task.id)),
    ).toBe(true)
    events.length = 0
    const watched = await agentRpc(computerTokenB, session2.id, 'task/setWatching', {
      id: task.id,
      watching: true,
    })
    expect(watched.response.status).toBe(200)
    expect(watched.body.watching).toBe(true)
    expect(
      events.some((e) => e.type === 'task.updated' && Number(e.taskId) === Number(task.id)),
    ).toBe(true)
    events.length = 0
    const pinnedAgain = await agentRpc(computerTokenB, session2.id, 'task/setPinned', {
      id: task.id,
      pinned: true,
    })
    expect(pinnedAgain.response.status).toBe(200)
    expect(events).toHaveLength(0)
    const watchedAgain = await agentRpc(computerTokenB, session2.id, 'task/setWatching', {
      id: task.id,
      watching: true,
    })
    expect(watchedAgain.response.status).toBe(200)
    expect(events).toHaveLength(0)
    unsubscribe()

    // 写入的是任务负责人 userA，而不是 Agent 2 的电脑 owner userB。
    const ownerView = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(ownerView.body.pinnedAt)).toBeGreaterThan(0)
    expect(ownerView.body.watching).toBe(true)
    const otherView = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(otherView.body.pinnedAt).toBeNull()
    const row = await target.one<{ userId: number }>(
      'SELECT "userId" FROM "taskUserStates" WHERE "taskId"=$1 AND "pinnedAt" IS NOT NULL',
      [task.id],
    )
    expect(Number(row?.userId)).toBe(userA.id)

    // 在岗 Agent 读 owner 的 pin/watch；read/@ 不返回。
    const agentBView = await agentRpc(computerTokenB, session2.id, 'task/get', { id: task.id })
    expect(agentBView.response.status).toBe(200)
    expect(Number(agentBView.body.pinnedAt)).toBeGreaterThan(0)
    expect(agentBView.body.watching).toBe(true)
    expect(agentBView.body).not.toHaveProperty('lastReadEventId')
    expect(agentBView.body).not.toHaveProperty('lastReadEventAt')
    expect(agentBView.body).not.toHaveProperty('lastMentionEventId')
    expect(agentBView.body).not.toHaveProperty('mentioned')
    const agentAView = await agentRpc(computerTokenA, session1.id, 'task/get', { id: task.id })
    expect(agentAView.response.status).toBe(200)
    expect(Number(agentAView.body.pinnedAt)).toBeGreaterThan(0)
    expect(agentAView.body.watching).toBe(true)
    expect(agentAView.body).not.toHaveProperty('lastReadEventId')
    expect(agentAView.body).not.toHaveProperty('lastReadEventAt')
    expect(agentAView.body).not.toHaveProperty('mentioned')

    // Agent 的 task/list 不返回 per-user 字段；Human 列表仍有自己的状态。
    const agentList = await agentRpc(computerTokenB, session2.id, 'task/list', { repoId })
    const agentItem = (agentList.body.items as Array<Record<string, unknown>>).find(
      (item) => Number(item.id) === Number(task.id),
    )
    expect(agentItem).toBeDefined()
    for (const field of [
      'lastReadEventId',
      'lastReadEventAt',
      'pinnedAt',
      'watching',
      'lastMentionEventId',
      'mentioned',
    ])
      expect(agentItem).not.toHaveProperty(field)
    const humanList = await rpcAs(userA.token, 'task/list', { repoId })
    const humanItem = (humanList.body.items as Array<Record<string, unknown>>).find(
      (item) => Number(item.id) === Number(task.id),
    )
    expect(Number(humanItem?.pinnedAt)).toBeGreaterThan(0)
    expect(humanItem?.watching).toBe(true)

    // 非任务成员 Agent 3：无 per-user 字段，但 ownerUserId 仍在。
    const sideTask = await createTaskAs(userA.token, repoId, 'Side task for agent 3')
    const sideAssigned = await rpcAs(userA.token, 'comment/create', {
      taskId: sideTask.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 3 }],
    })
    expect(sideAssigned.response.status).toBe(200)
    const sideSession = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=3 AND "desiredState"=$2',
      [sideTask.id, 'active'],
    )
    if (!sideSession) throw new Error('expected an active session for agent 3')
    const outsiderView = await agentRpc(computerTokenB, sideSession.id, 'task/get', { id: task.id })
    expect(outsiderView.response.status).toBe(200)
    expect(Number(outsiderView.body.ownerUserId)).toBe(userA.id)
    for (const field of [
      'lastReadEventId',
      'lastReadEventAt',
      'pinnedAt',
      'watching',
      'lastMentionEventId',
      'mentioned',
    ])
      expect(outsiderView.body).not.toHaveProperty(field)

    // 非 executor 的 Agent 1 被拒，且不改任何人的偏好。
    const denied = await agentRpc(computerTokenA, session1.id, 'task/setPinned', {
      id: task.id,
      pinned: true,
    })
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    // 特权 executor 本来就是该任务的 executor，照常允许。
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=$1', [task.id])
    const privileged = await agentRpc(computerTokenB, session2.id, 'task/setWatching', {
      id: task.id,
      watching: false,
    })
    expect(privileged.response.status).toBe(200)
    expect(privileged.body.watching).toBe(false)

    // 有 executor 但无负责人：读无 per-user，写拒绝。
    await target.client.query('UPDATE "tasks" SET "ownerUserId"=NULL WHERE "id"=$1', [task.id])
    const noOwnerView = await agentRpc(computerTokenB, session2.id, 'task/get', {
      id: task.id,
    })
    expect(noOwnerView.response.status).toBe(200)
    expect(noOwnerView.body.ownerUserId).toBeNull()
    for (const field of [
      'lastReadEventId',
      'lastReadEventAt',
      'pinnedAt',
      'watching',
      'lastMentionEventId',
      'mentioned',
    ])
      expect(noOwnerView.body).not.toHaveProperty(field)
    const noOwner = await agentRpc(computerTokenB, session2.id, 'task/setPinned', {
      id: task.id,
      pinned: true,
    })
    expect(noOwner.response.status).toBe(400)
    expect(noOwner.body.code).toBe('InvalidParams')
  })

  it('enforces recurringAgentIds candidates on task/update', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-recurring')
    await shareRepoWithB(repoId)
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[2]', repoId],
    )
    clearRepoVisibilityCache()
    const task = await createTaskAs(userA.token, repoId, 'Recurring')

    const owned = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(owned.response.status).toBe(200)

    const repoAgent = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurringAgentIds: [1, 2],
    })
    expect(repoAgent.response.status).toBe(200)

    const denied = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurringAgentIds: [3],
    })
    expect(denied.response.status).toBe(409)
    expect(denied.body.code).toBe('AgentNotAvailable')
  })

  it('keeps legacy recurringAgentIds on task/update but rejects new non-candidates', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-legacy-recurring')
    const task = await createTaskAs(userA.token, repoId, 'Legacy recurring')
    // 模拟本 PR 之前建的重复任务：recurringAgentId=3 属 B 的电脑、不在仓库候选里。
    await target.client.query(
      'UPDATE "tasks" SET "isRecurring"=true, "recurringAgentIds"=$1::jsonb WHERE "id"=$2',
      ['[3]', task.id],
    )

    const ruleOnly = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO',
      dtstart: Date.now(),
    })
    expect(ruleOnly.response.status).toBe(200)

    const keptLegacy = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurringAgentIds: [3, 1],
    })
    expect(keptLegacy.response.status).toBe(200)

    const newNonCandidate = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurringAgentIds: [3, 2],
    })
    expect(newNonCandidate.response.status).toBe(409)
    expect(newNonCandidate.body.code).toBe('AgentNotAvailable')
  })

  it('locks recurring settings once running, keeps the open title editable, and locks both when closed', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-state-locks')
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[1]', repoId],
    )
    clearRepoVisibilityCache()
    const task = await createTaskAs(userA.token, repoId, 'Lock me')

    // 待办：重复设置可改
    const backlogRecurring = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(backlogRecurring.response.status).toBe(200)

    // 加入 Agent → 进行中
    const joined = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(1, 'Agent A'),
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(joined.response.status).toBe(200)

    // 进行中：重复设置锁定，标题仍可改
    const recurringLocked = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      recurrenceRule: 'FREQ=WEEKLY',
    })
    expect(recurringLocked.response.status).toBe(400)
    expect(String(recurringLocked.body.message)).toContain('重复任务设置不可修改')

    const renamed = await rpcAs(userA.token, 'task/update', { id: task.id, title: 'Renamed' })
    expect(renamed.response.status).toBe(200)
    expect(renamed.body.title).toBe('Renamed')

    // 关闭后：标题与重复设置都锁定
    const closed = await rpcAs(userA.token, 'task/close', { id: task.id })
    expect(closed.response.status).toBe(200)

    const titleLocked = await rpcAs(userA.token, 'task/update', { id: task.id, title: 'Nope' })
    expect(titleLocked.response.status).toBe(400)
    expect(String(titleLocked.body.message)).toContain('任务已关闭，标题不可修改')

    const recurringClosed = await rpcAs(userA.token, 'task/update', {
      id: task.id,
      isRecurring: false,
    })
    expect(recurringClosed.response.status).toBe(400)
    expect(String(recurringClosed.body.message)).toContain('任务已关闭')
  })

  it('rejects adding a repo member Agent whose Computer was deleted', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-computer-deleted')
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[1]', repoId],
    )
    clearRepoVisibilityCache()

    // positive control：Computer 未删时，repo 成员 Agent 可配为周期 Agent。
    const allowed = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Recurring allowed',
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(allowed.response.status).toBe(200)

    // 只软删 Computer，Agent 行保持未删：库读侧把这类 Agent 视为 unavailable。
    await target.client.query('UPDATE "computers" SET "deletedAt"=1 WHERE "id"=1')
    const [agent] = await target.query<{ deletedAt: number | null }>(
      'SELECT "deletedAt" FROM "agents" WHERE "id"=1',
    )
    expect(agent?.deletedAt).toBeNull()

    const created = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Recurring rejected',
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(created.response.status).toBe(409)
    expect(created.body.code).toBe('ComputerDeleted')
    expect(created.body.data).toMatchObject({ agentId: 1, computerId: 1 })

    const plain = await createTaskAs(userA.token, repoId, 'Recurring update rejected')
    const updated = await rpcAs(userA.token, 'task/update', {
      id: plain.id,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(updated.response.status).toBe(409)
    expect(updated.body.code).toBe('ComputerDeleted')
    expect(updated.body.data).toMatchObject({ agentId: 1, computerId: 1 })
  })

  it('members can use another member repo agent (shared)', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-shared-agent')
    await shareRepoWithB(repoId)
    await target.client.query(
      'UPDATE "teams" SET "agentIds"=$1::jsonb WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=$2)',
      ['[1]', repoId],
    )
    clearRepoVisibilityCache()
    const task = await createTaskAs(userA.token, repoId, 'Shared agent')
    const used = await rpcAs(userB.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(1, 'Agent A'),
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    expect(used.response.status).toBe(200)
    const view = await rpcAs(userB.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toContain(1)
  })

  it('Agent 跨任务为子任务加入 Agent 时继承来源任务负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-inherit')
    await shareRepoWithB(repoId)
    const repoView = await rpcAs(userB.token, 'repo/get', { id: repoId })
    const addAgentRes = await rpcAs(userB.token, 'team/addAgent', {
      teamId: repoView.body.teamId,
      agentId: 2,
    })
    expect(addAgentRes.response.status).toBe(200)

    // 父任务：负责人 userA；agent 1（电脑 A）为执行者
    const parent = await createTaskAs(userA.token, repoId, 'Parent')
    await rpcAs(userA.token, 'task/setOwner', { id: parent.id, userId: userA.id })
    await rpcAs(userA.token, 'comment/create', {
      taskId: parent.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    await rpcAs(userA.token, 'comment/create', {
      taskId: parent.id,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [parent.id, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    // 子任务：userA 创建，负责人为空
    const child = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Child',
      parentTaskId: parent.id,
    })
    expect(child.body.ownerUserId).toBeNull()

    // agent 1 在子任务加入 agent 2（电脑 B owner userB）：应继承来源任务负责人 userA
    const added = await agentRpc(computerTokenA, session.id, 'comment/create', {
      taskId: Number(child.body.id),
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(added.response.status).toBe(200)
    const childView = await rpcAs(userA.token, 'task/get', { id: Number(child.body.id) })
    expect(Number(childView.body.ownerUserId)).toBe(userA.id)
  })
})

describe('AUTH-04 owner repo visibility', () => {
  it('task/create 首个 mention 非成员时不写负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-create-reject')
    const c = await insertUser('auth04-c')
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(c, 'C'))
    expect(task.ownerUserId).toBeNull()
    const [row] = await target.query<{ ownerUserId: number | null }>(
      'SELECT "ownerUserId" FROM "tasks" WHERE "id"=$1',
      [task.id],
    )
    expect(row?.ownerUserId).toBeNull()
  })

  it('task/create 首个非成员、第二个成员也不向后补位', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-create-nofallback')
    await shareRepoWithB(repoId)
    const c = await insertUser('auth04-c2')
    const task = await createTaskAs(
      userA.token,
      repoId,
      'T',
      mentionUser(c, 'C') + ' ' + mentionUser(userB.id, 'B'),
    )
    expect(task.ownerUserId).toBeNull()
  })

  it('task/create 首个 mention 是成员时写负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-create-allow')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(userB.id, 'B'))
    expect(Number(task.ownerUserId)).toBe(userB.id)
  })

  it('task/create 首个 mention 是超管时写负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-create-super')
    const s = await insertUser('auth04-cs', { isSuperAdmin: true })
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(s, 'S'))
    expect(Number(task.ownerUserId)).toBe(s)
  })

  it('comment/create 首个 mention 非成员时不写负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-comment-reject')
    const task = await createTaskAs(userA.token, repoId, 'T')
    const c = await insertUser('auth04-cc')
    const res = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionUser(c, 'C'),
    })
    expect(res.response.status).toBe(200)
    const [row] = await target.query<{ ownerUserId: number | null }>(
      'SELECT "ownerUserId" FROM "tasks" WHERE "id"=$1',
      [task.id],
    )
    expect(row?.ownerUserId).toBeNull()
  })

  it('comment/create 不写不可见的 Agent 电脑 owner，负责人=操作人，Agent 仍入组', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-agent-reject')
    const task = await createTaskAs(userA.token, repoId, 'T')
    const superToken = await seedHumanSession(db, 'auth04-super-agent', { isSuperAdmin: true })
    const superUserId = await userIdByLabel('auth04-super-agent')
    const res = await rpcAs(superToken, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(2, 'Agent B1'),
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    expect(res.response.status).toBe(200)
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(view.body.agentIds).toContain(2)
    // 操作人（超管）成为负责人；不可见的 Agent 电脑 owner（userB）未被写入
    expect(Number(view.body.ownerUserId)).toBe(superUserId)
  })

  it('comment/create Agent owner 可见时写负责人', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-agent-allow')
    const task = await createTaskAs(userA.token, repoId, 'T')
    await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: mentionAgent(1, 'Agent A'),
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(view.body.ownerUserId)).toBe(userA.id)
  })

  it('同一评论分配 Agent 并批准实施：按本条评论生效后的负责人判定', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-assign-confirm')
    const task = await createTaskAs(userA.token, repoId, 'T')
    expect(task.ownerUserId).toBeNull()
    const confirmed = await rpcAs(userA.token, 'comment/create', {
      taskId: task.id,
      content: '批准实施',
      workflowAction: 'confirm',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        { action: 'assign_role', role: 'executor', toAgentId: 1 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 1 },
      ],
    })
    expect(confirmed.response.status).toBe(200)
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(view.body.ownerUserId)).toBe(userA.id)
    expect(view.body.workflowStage).toBe('developing')
    expect(view.body.executorAgentId).toBe(1)
  })

  it('已有负责人时，非负责人不能在同一条评论里分配 Agent 并批准实施', async () => {
    const repoId = await createRepoAs(userA.token, 'collab-non-owner-confirm')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(userA.id, 'A'))
    expect(Number(task.ownerUserId)).toBe(userA.id)
    const denied = await rpcAs(userB.token, 'comment/create', {
      taskId: task.id,
      content: '批准实施',
      workflowAction: 'confirm',
      agentChanges: [
        { action: 'assign_agent', agentId: 2 },
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
      ],
    })
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(view.body.ownerUserId)).toBe(userA.id)
    expect(view.body.agentIds).toEqual([])
    expect(view.body.workflowStage).toBe('discussing')
  })

  it('task/setOwner 非成员与 disabled 被拒，成员与超管通过', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-setowner')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T')
    const c = await insertUser('auth04-so-c')
    const d = await insertUser('auth04-so-d', { status: 'disabled' })
    const s = await insertUser('auth04-so-s', { isSuperAdmin: true })

    const denyC = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: c })
    expect(denyC.response.status).toBe(400)
    expect(denyC.body.code).toBe('InvalidParams')
    expect((await rpcAs(userA.token, 'task/get', { id: task.id })).body.ownerUserId).toBeNull()

    const denyD = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: d })
    expect(denyD.response.status).toBe(400)
    expect(denyD.body.code).toBe('InvalidParams')

    const allowB = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: userB.id })
    expect(allowB.response.status).toBe(200)
    expect(Number(allowB.body.ownerUserId)).toBe(userB.id)

    const allowS = await rpcAs(userA.token, 'task/setOwner', { id: task.id, userId: s })
    expect(allowS.response.status).toBe(200)
    expect(Number(allowS.body.ownerUserId)).toBe(s)
  })

  it('task/update 换库：负责人可见两库时允许且负责人不变', async () => {
    const repoA = await createRepoAs(userA.token, 'auth04-cr-a')
    const repoB = await createRepoAs(userA.token, 'auth04-cr-b')
    await shareRepoWithB(repoA)
    await shareRepoWithB(repoB)
    const task = await createTaskAs(userA.token, repoA, 'T', mentionUser(userB.id, 'B'))
    expect(Number(task.ownerUserId)).toBe(userB.id)
    const moved = await rpcAs(userA.token, 'task/update', { id: task.id, repoId: repoB })
    expect(moved.response.status).toBe(200)
    expect(moved.body).toMatchObject({ repoId: repoB, ownerUserId: userB.id })
  })

  it('task/update 换库：负责人不可见目标库时拒绝且任务不变', async () => {
    const repoA = await createRepoAs(userA.token, 'auth04-cr2-a')
    const repoC = await createRepoAs(userB.token, 'auth04-cr2-c')
    await shareRepoWithB(repoA)
    const task = await createTaskAs(userA.token, repoA, 'T', mentionUser(userB.id, 'B'))
    const denied = await rpcAs(userA.token, 'task/update', { id: task.id, repoId: repoC })
    expect(denied.response.status).toBe(409)
    expect(denied.body.code).toBe('RepoNotInTeam')
    const view = await rpcAs(userA.token, 'task/get', { id: task.id })
    expect(Number(view.body.repoId)).toBe(repoA)
    expect(Number(view.body.ownerUserId)).toBe(userB.id)
  })

  it('task/update 换库：负责人不可见源库时拒绝', async () => {
    const repoA = await createRepoAs(userA.token, 'auth04-cr3-a')
    const repoB = await createRepoAs(userA.token, 'auth04-cr3-b')
    await shareRepoWithB(repoB)
    const task = await createTaskAs(userA.token, repoA, 'T')
    const c = await insertUser('auth04-cr3-c')
    await target.query('UPDATE "tasks" SET "ownerUserId"=$1 WHERE "id"=$2', [c, task.id])
    const denied = await rpcAs(userA.token, 'task/update', { id: task.id, repoId: repoB })
    expect(denied.response.status).toBe(400)
    expect(denied.body.code).toBe('InvalidParams')
  })

  it('task/update 换库：负责人为空时不约束', async () => {
    const repoA = await createRepoAs(userA.token, 'auth04-cr4-a')
    const repoC = await createRepoAs(userA.token, 'auth04-cr4-c')
    const task = await createTaskAs(userA.token, repoA, 'T')
    const moved = await rpcAs(userA.token, 'task/update', { id: task.id, repoId: repoC })
    expect(moved.response.status).toBe(200)
    expect(moved.body).toMatchObject({ repoId: repoC, ownerUserId: null })
  })

  it('task/update 换库：调用者不满足目标库准入时 403', async () => {
    const repoA = await createRepoAs(userA.token, 'auth04-cr5-a')
    const repoB = await createRepoAs(userB.token, 'auth04-cr5-b')
    await shareRepoWithB(repoA)
    const task = await createTaskAs(userA.token, repoA, 'T')
    const denied = await rpcAs(userB.token, 'task/update', { id: task.id, repoId: repoB })
    expect(denied.response.status).toBe(409)
    expect(denied.body.code).toBe('RepoNotInTeam')
  })

  it('成员可以退出团队，但不能移除其他成员', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-exit-self')
    await shareRepoWithB(repoId)
    const repo = await rpcAs(userA.token, 'repo/get', { id: repoId })
    const teamId = Number(repo.body.teamId)

    const removeOther = await rpcAs(userB.token, 'team/removeMember', {
      teamId,
      userId: userA.id,
    })
    expect(removeOther.response.status).toBe(403)

    const selfExit = await rpcAs(userB.token, 'team/removeMember', {
      teamId,
      userId: userB.id,
    })
    expect(selfExit.response.status).toBe(200)
    expect(selfExit.body.removed).toBe(true)
  })

  it('reopen 负责人仍可见时保留', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-ro-keep')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(userB.id, 'B'))
    await rpcAs(userA.token, 'task/close', { id: task.id })
    const reopened = await rpcAs(userA.token, 'task/reopen', { id: task.id })
    expect(reopened.response.status).toBe(200)
    expect(Number(reopened.body.ownerUserId)).toBe(userB.id)
  })

  it('reopen 不因负责人被移出成员而清空', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-ro-clear')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(userB.id, 'B'))
    await rpcAs(userA.token, 'task/close', { id: task.id })
    const repoForRemove = await rpcAs(userA.token, 'repo/get', { id: repoId })
    const removed = await rpcAs(userA.token, 'team/removeMember', {
      teamId: repoForRemove.body.teamId,
      userId: userB.id,
    })
    expect(removed.response.status).toBe(200)
    const [before] = await target.query<{ ownerUserId: number | null }>(
      'SELECT "ownerUserId" FROM "tasks" WHERE "id"=$1',
      [task.id],
    )
    expect(Number(before?.ownerUserId)).toBe(userB.id)
    const reopened = await rpcAs(userA.token, 'task/reopen', { id: task.id })
    expect(reopened.response.status).toBe(200)
    expect(Number(reopened.body.ownerUserId)).toBe(userB.id)
  })

  it('reopen 不因负责人已停用而清空', async () => {
    const repoId = await createRepoAs(userA.token, 'auth04-ro-disabled')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'T', mentionUser(userB.id, 'B'))
    await rpcAs(userA.token, 'task/close', { id: task.id })
    const d = await insertUser('auth04-ro-d', { status: 'disabled' })
    await target.query('UPDATE "tasks" SET "ownerUserId"=$1 WHERE "id"=$2', [d, task.id])
    const reopened = await rpcAs(userA.token, 'task/reopen', { id: task.id })
    expect(reopened.response.status).toBe(200)
    expect(Number(reopened.body.ownerUserId)).toBe(d)
  })
})

describe('D1 owner access revoked', () => {
  async function ownerFlag(token: string, taskId: number): Promise<boolean> {
    const res = await rpcAs(token, 'task/get', { id: taskId })
    expect(res.response.status).toBe(200)
    return res.body.ownerAccessDenied === true
  }

  async function listFlag(token: string, taskId: number, paginated: boolean): Promise<boolean> {
    const res = await rpcAs(token, 'task/list', paginated ? { limit: 50 } : {})
    expect(res.response.status).toBe(200)
    const items = res.body.items as Array<Record<string, unknown>>
    const row = items.find((item) => Number(item.id) === taskId)
    expect(row, `task ${taskId} must be listed`).toBeTruthy()
    return row?.ownerAccessDenied === true
  }

  it('停用/恢复翻转失权，task/list 两条路径都带字段', async () => {
    const repoId = await createRepoAs(userA.token, 'd1-disable')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'D1 disable', mentionUser(userB.id, 'B'))
    const taskId = Number(task.id)
    const superToken = await seedHumanSession(db, 'd1-super-disable', { isSuperAdmin: true })

    expect(await ownerFlag(userA.token, taskId)).toBe(false)
    expect(await listFlag(userA.token, taskId, false)).toBe(false)
    expect(await listFlag(userA.token, taskId, true)).toBe(false)

    const disabled = await rpcAs(superToken, 'user/disable', { id: userB.id, disabled: true })
    expect(disabled.response.status).toBe(200)
    expect(await ownerFlag(userA.token, taskId)).toBe(true)
    expect(await listFlag(userA.token, taskId, false)).toBe(true)
    expect(await listFlag(userA.token, taskId, true)).toBe(true)

    const restored = await rpcAs(superToken, 'user/disable', { id: userB.id, disabled: false })
    expect(restored.response.status).toBe(200)
    expect(await ownerFlag(userA.token, taskId)).toBe(false)
  })

  it('移出库/重新加入翻转失权，并为纯 owner 任务补发 task.updated', async () => {
    const repoId = await createRepoAs(userA.token, 'd1-remove')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'D1 remove', mentionUser(userB.id, 'B'))
    const taskId = Number(task.id)
    expect(await ownerFlag(userA.token, taskId)).toBe(false)

    const refreshed: number[] = []
    const unsubscribe = deps.globalEvents.subscribe((event) => {
      if (event.type === 'task.updated') refreshed.push(event.taskId)
    })
    try {
      const repoForRemove = await rpcAs(userA.token, 'repo/get', { id: repoId })
      const removed = await rpcAs(userA.token, 'team/removeMember', {
        teamId: repoForRemove.body.teamId,
        userId: userB.id,
      })
      expect(removed.response.status).toBe(200)
    } finally {
      unsubscribe()
    }
    // 纯 owner 任务没有 Agent 变化，撤权路径必须自己补发刷新
    expect(refreshed).toContain(taskId)
    expect(await ownerFlag(userA.token, taskId)).toBe(true)

    const reRepo = await rpcAs(userA.token, 'repo/get', { id: repoId })
    const reAdded = await rpcAs(userA.token, 'team/addMember', {
      teamId: reRepo.body.teamId,
      userId: userB.id,
    })
    expect(reAdded.response.status).toBe(200)
    expect(await ownerFlag(userA.token, taskId)).toBe(false)
  })

  it('超管降级后对其非成员库的任务失权，升回恢复', async () => {
    const repoId = await createRepoAs(userA.token, 'd1-downgrade')
    await shareRepoWithB(repoId)
    const downgradedToken = await seedHumanSession(db, 'd1-super-2', { isSuperAdmin: true })
    const downgradedId = await userIdByLabel('d1-super-2')
    const otherSuperToken = await seedHumanSession(db, 'd1-super-1', { isSuperAdmin: true })
    const task = await createTaskAs(
      userA.token,
      repoId,
      'D1 downgrade',
      mentionUser(downgradedId, 'S2'),
    )
    const taskId = Number(task.id)
    expect(Number(task.ownerUserId)).toBe(downgradedId)
    expect(await ownerFlag(userA.token, taskId)).toBe(false)

    const down = await rpcAs(otherSuperToken, 'user/setSuperAdmin', {
      id: downgradedId,
      isSuperAdmin: false,
    })
    expect(down.response.status).toBe(200)
    expect(await ownerFlag(userA.token, taskId)).toBe(true)

    const up = await rpcAs(otherSuperToken, 'user/setSuperAdmin', {
      id: downgradedId,
      isSuperAdmin: true,
    })
    expect(up.response.status).toBe(200)
    expect(await ownerFlag(userA.token, taskId)).toBe(false)
    expect(downgradedToken).toBeTruthy()
  })

  it('转交后失权消失并写审计；无负责人恒 false', async () => {
    const repoId = await createRepoAs(userA.token, 'd1-transfer')
    await shareRepoWithB(repoId)
    const task = await createTaskAs(userA.token, repoId, 'D1 transfer', mentionUser(userB.id, 'B'))
    const taskId = Number(task.id)
    const noOwner = await createTaskAs(userA.token, repoId, 'D1 no owner')
    const noOwnerGet = await rpcAs(userA.token, 'task/get', { id: Number(noOwner.id) })
    expect(noOwnerGet.body.ownerAccessDenied).toBe(false)

    const repoForRemove = await rpcAs(userA.token, 'repo/get', { id: repoId })
    await rpcAs(userA.token, 'team/removeMember', {
      teamId: repoForRemove.body.teamId,
      userId: userB.id,
    })
    expect(await ownerFlag(userA.token, taskId)).toBe(true)

    const transferred = await rpcAs(userA.token, 'task/setOwner', { id: taskId, userId: userA.id })
    expect(transferred.response.status).toBe(200)
    expect(transferred.body.ownerAccessDenied).toBe(false)

    const rows = await target.query<{
      before: Record<string, unknown>
      after: Record<string, unknown>
    }>(
      'SELECT "before","after" FROM "auditEvents" WHERE "action"=$1 AND "targetId"=$2 ORDER BY "id" DESC LIMIT 1',
      ['task/setOwner', String(taskId)],
    )
    expect(rows.length).toBe(1)
    expect(Number(rows[0]?.before.ownerUserId)).toBe(userB.id)
    expect(Number(rows[0]?.after.ownerUserId)).toBe(userA.id)
  })

  it('preference writes on a task in a deleted repo return 404', async () => {
    const repoId = await createRepoAs(userA.token, 'preference-deleted-repo')
    const task = await createTaskAs(userA.token, repoId, 'preference task')
    const taskId = Number(task.id)
    expect((await rpcAs(userA.token, 'repo/delete', { id: repoId })).response.status).toBe(200)

    const cases: Array<[string, Record<string, unknown>]> = [
      ['task/setPinned', { id: taskId, pinned: true }],
      ['task/setWatching', { id: taskId, watching: true }],
      ['task/markReadThrough', { taskId, eventId: 1 }],
    ]
    for (const [method, params] of cases) {
      const result = await rpcAs(userA.token, method, params)
      expect(result.response.status, method).toBe(404)
      expect(result.body.code, method).toBe('ObjectNotFound')
    }
  })

  it('deleting an agent hides it from team rosters without rewriting teams.agentIds', async () => {
    const created = await rpcAs(userA.token, 'team/create', { name: 'roster-team' })
    expect(created.response.status).toBe(200)
    const teamId = Number(created.body.id)
    const added = await rpcAs(userA.token, 'team/addAgent', { teamId, agentId: 1 })
    expect(added.response.status).toBe(200)

    const deleted = await rpcAs(userA.token, 'agent/delete', { id: 1 })
    expect(deleted.response.status).toBe(200)
    const detail = await rpcAs(userA.token, 'team/get', { id: teamId })
    expect(detail.body.agents).toEqual([])
    const row = await target.one<{ agentIds: number[] }>(
      'SELECT "agentIds" FROM "teams" WHERE "id"=$1',
      [teamId],
    )
    // 故意不回写：团队页/计数按读侧过滤，存储层保留 id。
    expect(row?.agentIds).toContain(1)
    const agentRow = await target.one<{ name: string }>('SELECT "name" FROM "agents" WHERE "id"=1')
    expect(agentRow?.name).toBe('Agent A')
  })

  it('copies only live non-task-scoped credentials to the next recurring instance', async () => {
    const repoId = await createRepoAs(userA.token, 'recurring-credentials')
    const live = await rpcAs(userA.token, 'credential/create', {
      name: 'recurring-live',
      scope: 'personal',
    })
    const gone = await rpcAs(userA.token, 'credential/create', {
      name: 'recurring-gone',
      scope: 'personal',
    })
    const liveId = Number(live.body.id)
    const goneId = Number(gone.body.id)
    const created = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Recurring credentials',
      isRecurring: true,
      recurringAgentIds: [1],
      description: `[${live.body.name}](mention://credential/${liveId}) [${gone.body.name}](mention://credential/${goneId})`,
    })
    expect(created.response.status).toBe(200)
    const taskId = Number(created.body.id)
    const temporary = await rpcAs(userA.token, 'credential/createTemporary', {
      taskId,
      name: 'temp.env',
      content: 'A=1',
      contentEncoding: 'utf8',
    })
    expect(temporary.response.status).toBe(200)
    const temporaryId = Number(temporary.body.credentialId)
    expect((await rpcAs(userA.token, 'credential/delete', { id: goneId })).response.status).toBe(
      200,
    )

    const closed = await rpcAs(userA.token, 'task/close', { id: taskId })
    expect(closed.response.status).toBe(200)
    const nextRows = await target.query<{ id: number; credentialIds: number[] }>(
      'SELECT "id","credentialIds" FROM "tasks" WHERE "id" <> $1 AND "relatedIds" @> $2::jsonb',
      [taskId, JSON.stringify([taskId])],
    )
    expect(nextRows).toHaveLength(1)
    const nextCredentials = nextRows[0]?.credentialIds ?? []
    expect(nextCredentials).toContain(liveId)
    expect(nextCredentials).not.toContain(goneId)
    expect(nextCredentials).not.toContain(temporaryId)
  })

  it('carries the executor-set pin to the next recurring instance', async () => {
    const repoId = await createRepoAs(userA.token, 'recurring-agent-pin')
    const created = await rpcAs(userA.token, 'task/create', {
      repoId,
      title: 'Recurring Agent Pin',
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now(),
      recurringAgentIds: [1],
    })
    expect(created.response.status).toBe(200)
    const taskId = Number(created.body.id)
    const triggered = await rpcAs(userA.token, 'task/trigger', { id: taskId })
    expect(triggered.response.status).toBe(200)
    await rpcAs(userA.token, 'comment/create', {
      taskId,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [taskId, 'active'],
    )
    if (!session) throw new Error('expected an active session for agent 1')

    const pinned = await agentRpc(computerTokenA, session.id, 'task/setPinned', {
      id: taskId,
      pinned: true,
    })
    expect(pinned.response.status).toBe(200)

    const closed = await rpcAs(userA.token, 'task/close', { id: taskId })
    expect(closed.response.status).toBe(200)
    const closedView = await rpcAs(userA.token, 'task/get', { id: taskId })
    expect(closedView.body.pinnedAt).toBeNull()

    const nextRows = await target.query<{ id: number }>(
      'SELECT "id" FROM "tasks" WHERE "id" <> $1 AND "relatedIds" @> $2::jsonb',
      [taskId, JSON.stringify([taskId])],
    )
    expect(nextRows).toHaveLength(1)
    const nextId = Number(nextRows[0]?.id)
    const nextView = await rpcAs(userA.token, 'task/get', { id: nextId })
    expect(Number(nextView.body.pinnedAt)).toBeGreaterThan(0)
  })
})

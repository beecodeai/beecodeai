import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { recordTaskEvent } from '../../src/task-events.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-parent-'))
  target = await openTestDatabase('task_parent')
  humanToken = await seedHumanSession(target.database, 'task-parent')
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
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

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function rpcAs(token: string, method: string, params: unknown = {}) {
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

async function userIdByLabel(prefix: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" ASC LIMIT 1',
    [`${prefix}%`],
  )
  if (!row) throw new Error(`missing user ${prefix}`)
  return Number(row.id)
}

async function createRepo(name: string): Promise<Record<string, unknown>> {
  return (
    await rpc('repo/create', {
      teamId: 1,
      name,
      repoType: 'git',
      gitUrl: `git@example/${name}.git`,
    })
  ).body
}

async function createRepoAs(token: string, name: string): Promise<Record<string, unknown>> {
  const me = await rpcAs(token, 'auth/me', {})
  const userId = Number((me.body as { user?: { id?: number } }).user?.id)
  const teams = await rpcAs(token, 'team/list', {})
  const teamId = Number(
    (teams.body.items as Array<{ id: number; ownerUserId: number }>).find(
      (team) => Number(team.ownerUserId) === userId,
    )?.id ?? 1,
  )
  return (
    await rpcAs(token, 'repo/create', {
      teamId,
      name,
      repoType: 'git',
      gitUrl: `git@example/${name}.git`,
    })
  ).body
}

async function createTask(
  repoId: unknown,
  title: string,
  parentTaskId?: number,
): Promise<Record<string, unknown>> {
  return (
    await rpc('task/create', {
      repoId,
      title,
      ...(parentTaskId === undefined ? {} : { parentTaskId }),
    })
  ).body
}

describe('task parent relationship', () => {
  it('creates a child task and exposes parentTaskId + parentTitle on read', async () => {
    const repo = await createRepo('parent-title')
    const parent = await createTask(repo.id, 'Parent')
    const child = await createTask(repo.id, 'Child', Number(parent.id))
    expect(child.parentTaskId).toBe(parent.id)

    const got = (await rpc('task/get', { id: child.id })).body
    expect(got.parentTaskId).toBe(parent.id)
    expect(got.parentTitle).toBe('Parent')

    const parentView = (await rpc('task/get', { id: parent.id })).body
    expect(parentView.childTasks).toEqual([{ id: child.id, title: 'Child' }])

    const list = (await rpc('task/list', {})).body as { items: Array<Record<string, unknown>> }
    expect(list.items.find((task) => task.id === child.id)?.parentTaskId).toBe(parent.id)
  })

  it('hides parentTitle when the parent task repo is soft-deleted', async () => {
    const parentRepo = await createRepo('parent-gone')
    const childRepo = await createRepo('child-live')
    const parent = await createTask(parentRepo.id, 'Gone parent')
    const child = await createTask(childRepo.id, 'Child', Number(parent.id))
    expect((await rpc('repo/delete', { id: parentRepo.id })).response.status).toBe(200)

    const got = (await rpc('task/get', { id: child.id })).body
    expect(got.parentTaskId).toBe(parent.id)
    expect(got.parentTitle).toBeNull()
  })

  it('defaults parentTaskId to null and reports no parentTitle', async () => {
    const repo = await createRepo('no-parent')
    const task = await createTask(repo.id, 'Top level')
    expect(task.parentTaskId).toBeNull()
    const got = (await rpc('task/get', { id: task.id })).body
    expect(got.parentTaskId).toBeNull()
    expect(got.parentTitle).toBeNull()
  })

  it('rejects missing and closed parents on create', async () => {
    const repo = await createRepo('create-invalid')
    const missing = await rpc('task/create', {
      repoId: repo.id,
      title: 'Missing parent',
      parentTaskId: 999999999,
    })
    expect(missing.response.ok).toBe(false)
    expect(missing.body.code).toBe('InvalidParams')

    const closedParent = await createTask(repo.id, 'Closed parent')
    await rpc('task/close', { id: closedParent.id })
    const closed = await rpc('task/create', {
      repoId: repo.id,
      title: 'Child of closed',
      parentTaskId: closedParent.id,
    })
    expect(closed.response.ok).toBe(false)
    expect(closed.body.code).toBe('InvalidParams')
  })

  it('sets, changes and clears the parent through task/setParent', async () => {
    const repo = await createRepo('setparent')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B')
    const c = await createTask(repo.id, 'C')

    const set = await rpc('task/setParent', { id: b.id, parentTaskId: a.id })
    expect(set.response.ok).toBe(true)
    expect(set.body).toEqual({ id: b.id, parentTaskId: a.id })

    const changed = await rpc('task/setParent', { id: b.id, parentTaskId: c.id })
    expect(changed.body.parentTaskId).toBe(c.id)

    const cleared = await rpc('task/setParent', { id: b.id, parentTaskId: null })
    expect(cleared.body.parentTaskId).toBeNull()
    expect((await rpc('task/get', { id: b.id })).body.parentTaskId).toBeNull()
  })

  it('rejects self-parent, cycles, closed parents and missing tasks', async () => {
    const repo = await createRepo('setparent-invalid')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B', Number(a.id))

    const self = await rpc('task/setParent', { id: a.id, parentTaskId: a.id })
    expect(self.body.code).toBe('InvalidParams')

    const cycle = await rpc('task/setParent', { id: a.id, parentTaskId: b.id })
    expect(cycle.body.code).toBe('InvalidParams')

    await rpc('task/close', { id: a.id })
    const closed = await rpc('task/setParent', { id: b.id, parentTaskId: a.id })
    expect(closed.body.code).toBe('InvalidParams')

    const missingTarget = await rpc('task/setParent', { id: 999999999, parentTaskId: null })
    expect(missingTarget.body.code).toBe('ObjectNotFound')
  })

  it('sets, clears and combines parent changes through task/update', async () => {
    const repo = await createRepo('task-update-parent')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B')
    const c = await createTask(repo.id, 'C')
    const d = await createTask(repo.id, 'D')

    const set = await rpc('task/update', { id: b.id, parentTaskId: a.id })
    expect(set.response.ok).toBe(true)
    expect(set.body.parentTaskId).toBe(a.id)
    expect((await rpc('task/get', { id: b.id })).body.parentTaskId).toBe(a.id)

    const omitted = await rpc('task/update', { id: b.id, title: 'B renamed' })
    expect(omitted.body.parentTaskId).toBe(a.id)
    expect(omitted.body.title).toBe('B renamed')

    const combined = await rpc('task/update', {
      id: b.id,
      title: 'B final',
      parentTaskId: null,
    })
    expect(combined.body.parentTaskId).toBeNull()
    expect(combined.body.title).toBe('B final')

    const before = await rpc('task/get', { id: b.id })
    const invalid = await rpc('task/update', {
      id: b.id,
      title: 'should rollback',
      parentTaskId: 999999999,
    })
    expect(invalid.body.code).toBe('InvalidParams')
    const after = await rpc('task/get', { id: b.id })
    expect(after.body.title).toBe('B final')
    expect(after.body.parentTaskId).toBeNull()
    expect(after.body.updatedAt).toBe(before.body.updatedAt)

    const self = await rpc('task/update', { id: c.id, parentTaskId: c.id })
    expect(self.body.code).toBe('InvalidParams')

    await rpc('task/update', { id: b.id, parentTaskId: a.id })
    const cycle = await rpc('task/update', { id: a.id, parentTaskId: b.id })
    expect(cycle.body.code).toBe('InvalidParams')

    await rpc('task/close', { id: a.id })
    const closedParent = await rpc('task/update', { id: c.id, parentTaskId: a.id })
    expect(closedParent.body.code).toBe('InvalidParams')

    await rpc('task/close', { id: c.id })
    const closedChildSet = await rpc('task/update', { id: c.id, parentTaskId: d.id })
    expect(closedChildSet.response.ok).toBe(true)
    const closedChildClear = await rpc('task/update', { id: c.id, parentTaskId: null })
    expect(closedChildClear.response.ok).toBe(true)

    const otherToken = await seedHumanSession(target.database, 'task-update-no-access')
    const otherRepo = await createRepoAs(otherToken, 'task-update-no-access')
    const otherTask = await rpcAs(otherToken, 'task/create', {
      repoId: otherRepo.id,
      title: 'Other',
    })
    const denied = await rpc('task/update', { id: otherTask.body.id, parentTaskId: null })
    expect(denied.response.status).toBe(403)
  })

  it('lets a member-owner Agent setParent, rejects an Agent without task access', async () => {
    const db = target.database
    const otherToken = await seedHumanSession(db, 'task-parent-other')
    const humanId = await userIdByLabel('task-parent')
    const computerToken = `1.${Buffer.alloc(32, 0x52).toString('base64url')}`
    await target.client.query(
      'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)',
      [humanId, 'Agent C', computerTokenHash(computerToken)],
    )
    await encryptSeededSecrets(target.database.orm)
    await target.client.query(
      'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$1,1,$2,1,1)',
      ['Agent A', 'claude'],
    )
    await target.syncIdentities()

    const repo = await createRepo('agent-setparent')
    const parent = await createTask(repo.id, 'Parent')
    const child = await createTask(repo.id, 'Child')
    await rpc('comment/create', {
      taskId: child.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1 }],
    })
    const session = await target.one<{ id: number }>(
      'SELECT "id" FROM "sessions" WHERE "taskId"=$1 AND "agentId"=1 AND "desiredState"=$2',
      [child.id, 'active'],
    )
    if (!session) throw new Error('expected an active session')

    const ok = await agentRpc(computerToken, session.id, 'task/setParent', {
      id: child.id,
      parentTaskId: parent.id,
    })
    expect(ok.response.status).toBe(200)

    const otherRepo = await createRepoAs(otherToken, 'agent-no-access')
    const otherTask = await rpcAs(otherToken, 'task/create', {
      repoId: otherRepo.id,
      title: 'Other',
    })
    const denied = await agentRpc(computerToken, session.id, 'task/setParent', {
      id: otherTask.body.id,
      parentTaskId: null,
    })
    expect(denied.response.status).toBe(403)
  })

  it('cross-repo setParent/create require parent readable; title echo stays', async () => {
    const otherToken = await seedHumanSession(target.database, 'task-parent-other')
    const humanId = await userIdByLabel('task-parent')
    const repoA = await createRepo('cross-a')
    const repoB = await createRepoAs(otherToken, 'cross-b')
    const bInA = await createTask(repoA.id, 'B in A')
    const bTask = await rpcAs(otherToken, 'task/create', {
      repoId: repoB.id,
      title: 'B',
    })

    const setDenied = await rpc('task/setParent', { id: bInA.id, parentTaskId: bTask.body.id })
    expect(setDenied.response.status).toBe(403)
    expect(setDenied.body.code).toBe('PermissionDenied')
    expect((await rpc('task/get', { id: bInA.id })).body.parentTaskId).toBeNull()

    const updateDenied = await rpc('task/update', {
      id: bInA.id,
      parentTaskId: bTask.body.id,
    })
    expect(updateDenied.response.status).toBe(403)
    expect((await rpc('task/get', { id: bInA.id })).body.parentTaskId).toBeNull()

    const beforeCreate = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "tasks"')
    const createDenied = await rpc('task/create', {
      repoId: repoA.id,
      title: 'child cross denied',
      parentTaskId: bTask.body.id,
    })
    expect(createDenied.response.status).toBe(403)
    const afterCreate = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "tasks"')
    expect(afterCreate?.n).toBe(beforeCreate?.n)

    const sharedRepo = await rpcAs(otherToken, 'repo/get', { id: repoB.id })
    await rpcAs(otherToken, 'team/addMember', {
      teamId: sharedRepo.body.teamId,
      userId: humanId,
    })

    const set = await rpc('task/setParent', { id: bInA.id, parentTaskId: bTask.body.id })
    expect(set.response.status).toBe(200)
    expect(set.body.parentTaskId).toBe(bTask.body.id)

    const created = await rpc('task/create', {
      repoId: repoA.id,
      title: 'child cross',
      parentTaskId: bTask.body.id,
    })
    expect(created.response.status).toBe(200)

    // 读侧标题回显保留：viewer 只在子任务团队，不在父任务团队。
    const viewerToken = await seedHumanSession(target.database, 'task-parent-viewer')
    const viewerId = await userIdByLabel('task-parent-viewer')
    await rpc('team/addMember', { teamId: 1, userId: viewerId })
    const viewed = await rpcAs(viewerToken, 'task/get', { id: bInA.id })
    expect(viewed.body.parentTaskId).toBe(bTask.body.id)
    expect(viewed.body.parentTitle).toBe('B')
    const viewerSet = await rpcAs(viewerToken, 'task/update', {
      id: bInA.id,
      parentTaskId: bTask.body.id,
    })
    expect(viewerSet.response.status).toBe(403)
  })

  it('@task cross-repo writes a backlink only when both repos are accessible', async () => {
    const db = target.database
    const otherToken = await seedHumanSession(db, 'task-parent-other')
    const humanId = await userIdByLabel('task-parent')
    const repoA = await createRepo('mention-a')
    const repoB = await createRepoAs(otherToken, 'mention-b')
    const aTask = await createTask(repoA.id, 'A')
    const bTask = await rpcAs(otherToken, 'task/create', { repoId: repoB.id, title: 'B' })

    const mention = `[@B](mention://task/${String(bTask.body.id)})`
    const first = await rpc('comment/create', { taskId: aTask.id, content: mention })
    expect(first.response.status).toBe(200)
    expect((await rpc('task/get', { id: aTask.id })).body.relatedIds).toEqual([])
    const noLinks = await target.one<{ n: number }>(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"=$1',
      ['tasks_linked'],
    )
    expect(Number(noLinks.n)).toBe(0)

    const sharedRepo = await rpcAs(otherToken, 'repo/get', { id: repoB.id })
    await rpcAs(otherToken, 'team/addMember', {
      teamId: sharedRepo.body.teamId,
      userId: humanId,
    })
    const second = await rpc('comment/create', { taskId: aTask.id, content: mention })
    expect(second.response.status).toBe(200)
    const related = (await rpc('task/get', { id: aTask.id })).body.relatedIds as number[]
    expect(related.map((id) => Number(id))).toContain(Number(bTask.body.id))
    const links = await target.one<{ n: number }>(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"=$1',
      ['tasks_linked'],
    )
    expect(Number(links.n)).toBeGreaterThan(0)
  })

  it('comment reference writes bidirectional backlinks but does not wake the referenced task', async () => {
    const repo = await createRepo('no-wake')
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B')
    const wakeTask = vi.spyOn(deps.coordinator, 'wakeTask')
    wakeTask.mockClear()

    const res = await rpc('comment/create', {
      taskId: a.id,
      content: `[B](mention://task/${String(b.id)})`,
    })
    expect(res.response.status).toBe(200)
    expect(wakeTask).toHaveBeenCalledWith(Number(a.id))
    expect(wakeTask).not.toHaveBeenCalledWith(Number(b.id))
    wakeTask.mockRestore()

    const aRelated = (await rpc('task/get', { id: a.id })).body.relatedIds as number[]
    const bRelated = (await rpc('task/get', { id: b.id })).body.relatedIds as number[]
    expect(aRelated.map((id) => Number(id))).toContain(Number(b.id))
    expect(bRelated.map((id) => Number(id))).toContain(Number(a.id))
    const links = await target.one<{ n: number }>(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"=$1',
      ['tasks_linked'],
    )
    expect(Number(links.n)).toBe(2)
  })

  it('comment reference does not create or reactivate the referenced task session', async () => {
    const repo = await createRepo('link-session')
    const computer = await rpc('computer/create', { name: 'link computer' })
    const agent = (
      await rpc('agent/create', {
        name: 'link agent',
        computerId: computer.body.computerId,
        runtimeType: 'claude',
      })
    ).body
    const a = await createTask(repo.id, 'A')
    const b = await createTask(repo.id, 'B')
    const c = await createTask(repo.id, 'C')
    const now = Date.now()
    for (const task of [b, c])
      await target.query('UPDATE "tasks" SET "agentIds"=$2::jsonb WHERE "id"=$1', [
        task.id,
        JSON.stringify([agent.id]),
      ])
    // B 有可复用的已结束会话：旧逻辑会把它改回 active；C 从没有会话：旧逻辑会新建。
    await target.query(
      `INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","lastStatus","createdAt","updatedAt","desiredEndedAt")
       VALUES ($1,$2,$3,'ended','agent_paused','ended',$4,$4,$4)`,
      [b.id, agent.id, agent.computerId, now],
    )

    const res = await rpc('comment/create', {
      taskId: a.id,
      content: `[B](mention://task/${String(b.id)}) [C](mention://task/${String(c.id)})`,
    })
    expect(res.response.status).toBe(200)

    expect(
      await target.query('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1', [b.id]),
    ).toEqual([{ desiredState: 'ended' }])
    expect(await target.query('SELECT "id" FROM "sessions" WHERE "taskId"=$1', [c.id])).toEqual([])
  })

  it('light reaction does not create or reactivate a session but still wakes the task', async () => {
    const repo = await createRepo('reaction-session')
    const computer = await rpc('computer/create', { name: 'reaction computer' })
    const agent = (
      await rpc('agent/create', {
        name: 'reaction agent',
        computerId: computer.body.computerId,
        runtimeType: 'claude',
      })
    ).body
    const ended = await createTask(repo.id, 'Ended session')
    const fresh = await createTask(repo.id, 'No session')
    const endedTarget = (await rpc('comment/create', { taskId: ended.id, content: 'target' })).body
    const freshTarget = (await rpc('comment/create', { taskId: fresh.id, content: 'target' })).body
    for (const task of [ended, fresh])
      await target.query('UPDATE "tasks" SET "agentIds"=$2::jsonb WHERE "id"=$1', [
        task.id,
        JSON.stringify([agent.id]),
      ])
    await target.query(
      `INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","lastStatus","createdAt","updatedAt","desiredEndedAt")
       VALUES ($1,$2,$3,'ended','close','ended',$4,$4,$4)`,
      [ended.id, agent.id, agent.computerId, Date.now()],
    )

    const wakeTask = vi.spyOn(deps.coordinator, 'wakeTask')
    wakeTask.mockClear()
    const first = await rpc('comment/create', {
      taskId: ended.id,
      content: '👍',
      reactionToEventId: endedTarget.id,
    })
    expect(first.response.status).toBe(200)
    // 43590 的合同：轻回复仍全量广播唤醒已有 active 会话。
    expect(wakeTask).toHaveBeenCalledWith(Number(ended.id))
    expect(
      await target.query('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1', [ended.id]),
    ).toEqual([{ desiredState: 'ended' }])

    const second = await rpc('comment/create', {
      taskId: fresh.id,
      content: '👍',
      reactionToEventId: freshTarget.id,
    })
    expect(second.response.status).toBe(200)
    expect(await target.query('SELECT "id" FROM "sessions" WHERE "taskId"=$1', [fresh.id])).toEqual(
      [],
    )
    wakeTask.mockRestore()
  })

  it('privilege toggle creates a session so the agent learns the change', async () => {
    const repo = await createRepo('privilege-session')
    const computer = await rpc('computer/create', { name: 'privilege computer' })
    const agent = (
      await rpc('agent/create', {
        name: 'privilege agent',
        computerId: computer.body.computerId,
        runtimeType: 'claude',
      })
    ).body
    const task = await createTask(repo.id, 'Privilege')
    await target.query('UPDATE "tasks" SET "agentIds"=$2::jsonb, "ownerUserId"=$3 WHERE "id"=$1', [
      task.id,
      JSON.stringify([agent.id]),
      await userIdByLabel('task-parent'),
    ])

    const res = await rpc('comment/create', {
      taskId: task.id,
      content: '开启特权',
      workflowAction: 'enter-privileged',
    })
    expect(res.response.status).toBe(200)
    expect(
      await target.query('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1', [task.id]),
    ).toEqual([{ desiredState: 'active' }])
    expect(
      (await target.one('SELECT "privilegedMode" FROM "tasks" WHERE "id"=$1', [task.id]))
        ?.privilegedMode,
    ).toBe(true)
  })

  it('exit privilege also creates a session', async () => {
    const repo = await createRepo('exit-privilege-session')
    const computer = await rpc('computer/create', { name: 'exit privilege computer' })
    const agent = (
      await rpc('agent/create', {
        name: 'exit privilege agent',
        computerId: computer.body.computerId,
        runtimeType: 'claude',
      })
    ).body
    const task = await createTask(repo.id, 'Exit privilege')
    await target.query(
      'UPDATE "tasks" SET "agentIds"=$2::jsonb, "ownerUserId"=$3, "privilegedMode"=true WHERE "id"=$1',
      [task.id, JSON.stringify([agent.id]), await userIdByLabel('task-parent')],
    )

    const res = await rpc('comment/create', {
      taskId: task.id,
      content: '关闭特权',
      workflowAction: 'exit-privileged',
    })
    expect(res.response.status).toBe(200)
    expect(
      await target.query('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1', [task.id]),
    ).toEqual([{ desiredState: 'active' }])
    expect(
      (await target.one('SELECT "privilegedMode" FROM "tasks" WHERE "id"=$1', [task.id]))
        ?.privilegedMode,
    ).toBe(false)
  })

  it('accept reaction still reactivates the session', async () => {
    const repo = await createRepo('accept-session')
    const computer = await rpc('computer/create', { name: 'accept computer' })
    const agent = (
      await rpc('agent/create', {
        name: 'accept agent',
        computerId: computer.body.computerId,
        runtimeType: 'claude',
      })
    ).body
    const task = await createTask(repo.id, 'Accept')
    const reviewTarget = (await rpc('comment/create', { taskId: task.id, content: 'card' })).body
    await target.query('UPDATE "tasks" SET "agentIds"=$2::jsonb WHERE "id"=$1', [
      task.id,
      JSON.stringify([agent.id]),
    ])
    await target.query(
      `INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","lastStatus","createdAt","updatedAt","desiredEndedAt")
       VALUES ($1,$2,$3,'ended','agent_paused','ended',$4,$4,$4)`,
      [task.id, agent.id, agent.computerId, Date.now()],
    )

    await deps.committedChanges.transaction(deps.db.orm, (tx, changes) =>
      recordTaskEvent(
        tx,
        {
          taskId: Number(task.id),
          type: 'reaction',
          author: { type: 'system', id: null, taskId: null },
          content: '',
          reactionToEventId: Number(reviewTarget.id),
          workflowAction: 'accept',
        },
        changes,
      ),
    )
    expect(
      await target.query('SELECT "desiredState" FROM "sessions" WHERE "taskId"=$1', [task.id]),
    ).toEqual([{ desiredState: 'active' }])
  })
})

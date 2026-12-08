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
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let daemonBase: string
let db: ServerDatabase
let api: Server
let daemon: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let baseLabel: string
let merged: boolean
const daemonCalls: string[] = []
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'parent-delegation-'))
  baseLabel = 'feature/integration'
  merged = false
  daemonCalls.length = 0
  daemon = createServer(async (req, res) => {
    daemonCalls.push(req.url ?? '')
    let result: unknown
    if (req.url === '/api/daemon/pullRequest/status') {
      result = { state: merged ? 'merged' : 'open', base: { label: baseLabel } }
    } else if (req.url === '/api/daemon/pullRequest/view') {
      result = mergeableSnapshot()
    } else if (req.url === '/api/daemon/pullRequest/merge') {
      merged = true
      result = {
        outcome: 'merged',
        cliSucceeded: true,
        cliFailureReason: null,
        diagnostic: null,
        snapshot: {
          ...mergeableSnapshot(),
          state: 'merged',
          mergeable: false,
          mergeState: 'terminal',
        },
      }
    } else {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'MethodNotFound', message: 'missing' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const daemonAddress = daemon.address()
  if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('missing daemon address')
  daemonBase = `http://127.0.0.1:${daemonAddress.port}`

  target = await openTestDatabase('parent_delegation')
  db = target.database
  await target.client.query(
    'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$u1@test$$,$$U1$$,$$active$$,$$x$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, daemonBase)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$A$$,1,$$claude$$,1,1),(2,$$B$$,1,$$claude$$,1,1),(3,$$D$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","createdAt","updatedAt") VALUES (1,1,$$Parent$$,$$open$$,NULL,$$[1]$$::jsonb,1,1,$$discussing$$,false,1,1),(2,1,$$Child$$,$$open$$,1,$$[2]$$::jsonb,2,2,$$discussing$$,false,1,1),(3,1,$$Grand$$,$$open$$,2,$$[2]$$::jsonb,2,2,$$discussing$$,false,1,1),(4,1,$$Other$$,$$open$$,NULL,$$[3]$$::jsonb,3,3,$$discussing$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1),(2,2,2,1,$$active$$,1,1),(3,4,3,1,$$active$$,1,1)',
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const apiAddress = api.address()
  if (!apiAddress || typeof apiAddress === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${apiAddress.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

function mergeableSnapshot() {
  return {
    title: 'BPR',
    body: 'BPR body',
    state: 'open',
    author: 'dev',
    isDraft: false,
    head: { label: 'feature/head', sha: 'abc' },
    base: { label: baseLabel },
    updatedAt: 1,
    mergeable: true,
    mergeState: 'mergeable',
    mergeConditions: [],
    changeSummary: {
      status: 'available',
      commitCount: 1,
      changedFileCount: 1,
      deletedFileCount: 0,
      addedLineCount: 1,
      deletedLineCount: 0,
      lowerBoundFields: [],
    },
  }
}

async function agentRpc(method: string, params: unknown, sessionId = 1) {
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

async function setStage(taskId: number, stage: string) {
  await target.client.query(`UPDATE "tasks" SET "workflowStage"=$$${stage}$$ WHERE "id"=${taskId}`)
}

function action(taskId: number, workflowAction: string) {
  return { taskId, content: 'x', workflowAction }
}

describe('parent executor delegation', () => {
  it('allows the parent executor to approve a direct child proposal', async () => {
    const result = await agentRpc('comment/create', action(2, 'confirm'), 1)
    expect(result.response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'developing',
    })
  })

  it('allows the parent executor to accept, reject, rediscuss and end a direct child', async () => {
    await setStage(2, 'acceptance')
    expect((await agentRpc('comment/create', action(2, 'confirm'), 1)).response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'done',
    })

    await setStage(2, 'acceptance')
    expect((await agentRpc('comment/create', action(2, 'reject'), 1)).response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'developing',
    })

    await setStage(2, 'developing')
    expect((await agentRpc('comment/create', action(2, 'rediscuss'), 1)).response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'discussing',
    })

    await setStage(2, 'discussing')
    expect((await agentRpc('comment/create', action(2, 'end'), 1)).response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'done',
    })
  })

  it('denies reviewer-only actions to the parent executor', async () => {
    await setStage(2, 'acceptance')
    // accept 是 reviewer 专属：父 executor 只能代行 owner 动作，不能替子任务审查。
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept' },
      1,
    )
    expect(accepted.response.status).toBe(403)
    expect(accepted.body.code).toBe('PermissionDenied')
    expect(accepted.body.message).toBe('审查通过只能由任务的审查者发起')
  })

  it('names the session mismatch when the child reviewer acts from a parent session', async () => {
    // agent 2 是 task 2 的 reviewer，但把会话开在父任务 task 1：角色匹配、会话错位。
    await target.client.query(
      'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (4,1,2,1,$$active$$,1,1)',
    )
    await setStage(2, 'acceptance')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept' },
      4,
    )
    expect(accepted.response.status).toBe(403)
    expect(accepted.body.message).toBe('审查通过只能由任务的审查者发起')

    const rejected = await agentRpc('comment/create', action(2, 'reject'), 4)
    expect(rejected.response.status).toBe(403)
    expect(rejected.body.message).toBe('退回实施只能由任务的审查者发起')
  })

  it('names the required role when the actor is not qualified', async () => {
    // agent 3 与 task 2 无任何角色：角色不够，文案指出要求的角色。
    await setStage(2, 'acceptance')
    const rejected = await agentRpc('comment/create', action(2, 'reject'), 3)
    expect(rejected.response.status).toBe(403)
    expect(rejected.body.message).toBe('退回实施只能由任务的审查者发起')

    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept' },
      3,
    )
    expect(accepted.response.status).toBe(403)
    expect(accepted.body.message).toBe('审查通过只能由任务的审查者发起')

    // executor 专属动作：带附件即可越过卡的机械校验，权限仍按 executor 角色判定。
    await setStage(2, 'developing')
    const proposal = await agentRpc(
      'comment/create',
      {
        taskId: 2,
        content: 'x [@U1](mention://user/1)',
        workflowAction: 'proposal',
        attachmentRefs: ['mention://attachment/1.md'],
      },
      3,
    )
    expect(proposal.response.status).toBe(403)
    expect(proposal.body.message).toBe('提交提案只能由任务的执行者发起')
  })

  it('denies privilege toggles to the parent executor', async () => {
    const enter = await agentRpc('comment/create', action(2, 'enter-privileged'), 1)
    expect(enter.response.status).toBe(403)
    expect(enter.body.code).toBe('PermissionDenied')
  })

  it('allows member management on a direct child via comment agentChanges', async () => {
    const update = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', agentChanges: [{ action: 'assign_agent', agentId: 3 }] },
      1,
    )
    expect(update.response.status).toBe(200)
    expect(await target.one('SELECT "agentIds" FROM "tasks" WHERE "id"=2')).toEqual({
      agentIds: [2, 3],
    })

    const commentChanges = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', agentChanges: [{ action: 'assign_agent', agentId: 1 }] },
      1,
    )
    expect(commentChanges.response.status).toBe(200)
    expect(await target.one('SELECT "agentIds" FROM "tasks" WHERE "id"=2')).toEqual({
      agentIds: [2, 3, 1],
    })
  })

  it('denies non-parent, grandchild and unrelated tasks', async () => {
    const grand = await agentRpc('comment/create', action(3, 'confirm'), 1)
    expect(grand.response.status).toBe(403)
    expect(grand.body.code).toBe('PermissionDenied')

    const unrelated = await agentRpc('comment/create', action(4, 'confirm'), 1)
    expect(unrelated.response.status).toBe(403)
    expect(unrelated.body.code).toBe('PermissionDenied')

    const otherAgent = await agentRpc('comment/create', action(2, 'confirm'), 3)
    expect(otherAgent.response.status).toBe(403)
    expect(otherAgent.body.code).toBe('PermissionDenied')
  })

  it('denies once the parent is closed, executor changed or author removed', async () => {
    await target.client.query('UPDATE "tasks" SET "status"=$$closed$$ WHERE "id"=1')
    expect((await agentRpc('comment/create', action(2, 'confirm'), 1)).response.status).toBe(403)

    await target.client.query(
      'UPDATE "tasks" SET "status"=$$open$$,"executorAgentId"=2 WHERE "id"=1',
    )
    expect((await agentRpc('comment/create', action(2, 'confirm'), 1)).response.status).toBe(403)

    await target.client.query(
      'UPDATE "tasks" SET "executorAgentId"=1,"agentIds"=$$[]$$::jsonb WHERE "id"=1',
    )
    expect((await agentRpc('comment/create', action(2, 'confirm'), 1)).response.status).toBe(403)
  })

  it('allows merging a direct child non-main PR and denies main', async () => {
    const params = { taskId: 2, url: 'https://github.com/acme/repo/pull/42' }
    const allowed = await agentRpc('pullRequest/merge', params, 1)
    expect(allowed.response.status).toBe(200)
    expect(allowed.body.outcome).toBe('merged')
    expect(daemonCalls).toContain('/api/daemon/pullRequest/merge')
    expect(
      await target.one(
        'SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=2 AND "type"=$$pull_request_merged$$',
      ),
    ).toEqual({ n: 1 })

    daemonCalls.length = 0
    merged = false
    baseLabel = 'main'
    const denied = await agentRpc('pullRequest/merge', params, 1)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    expect(daemonCalls).not.toContain('/api/daemon/pullRequest/merge')
  })

  it('rejects a non-parent caller session for another task at routing', async () => {
    const result = await agentRpc(
      'pullRequest/merge',
      { taskId: 2, url: 'https://github.com/acme/repo/pull/42' },
      3,
    )
    expect(result.response.status).toBe(404)
    expect(result.body.code).toBe('SessionNotFound')
    expect(daemonCalls).toEqual([])
  })

  it('rejects accept / reviewer reject when the target is not a comment', async () => {
    await target.client.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt","content","relatedTaskId") VALUES
        (2,'agents_updated','user',20,'agents',NULL),
        (2,'child_event','system',21,'child',3),
        (2,'workflow_action','user',22,'confirm',NULL)`,
    )
    const rows = (
      await target.client.query(
        `SELECT "id","type" FROM "taskEvents" WHERE "taskId"=2 AND "type" IN ('agents_updated','child_event','workflow_action') ORDER BY "id"`,
      )
    ).rows as Array<{ id: number; type: string }>

    for (const row of rows) {
      const accepted = await agentRpc(
        'comment/create',
        { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: row.id },
        2,
      )
      expect(accepted.response.status, row.type).toBe(400)
      expect(accepted.body.code, row.type).toBe('InvalidParams')
    }
    // reviewer reject 同样要求被审对象是评论。
    const rejected = await agentRpc(
      'comment/create',
      {
        taskId: 2,
        content: 'blocking',
        workflowAction: 'reject',
        reactionToEventId: rows[0]!.id,
      },
      2,
    )
    expect(rejected.response.status).toBe(400)
    expect(rejected.body.code).toBe('InvalidParams')
  })

  it('keeps the parent task own PR permission unchanged', async () => {
    const params = { taskId: 1, url: 'https://github.com/acme/repo/pull/7' }
    baseLabel = 'main'
    const denied = await agentRpc('pullRequest/merge', params, 1)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    daemonCalls.length = 0
    baseLabel = 'feature/integration'
    merged = false
    const allowed = await agentRpc('pullRequest/merge', params, 1)
    expect(allowed.response.status).toBe(200)
    expect(allowed.body.outcome).toBe('merged')
  })
})

async function insertCredential(input: {
  id: number
  ownerUserId?: number | null
  taskId?: number | null
}): Promise<void> {
  await target.client.query(
    'INSERT INTO "credentials" ("id","name","ownerUserId","taskId","createdAt","updatedAt") VALUES ($1,$2,$3,$4,1,1)',
    [
      input.id,
      'cred-' + String(input.id),
      input.ownerUserId === undefined ? 1 : input.ownerUserId,
      input.taskId ?? null,
    ],
  )
}

async function setTaskCredentialIds(taskId: number, ids: number[]): Promise<void> {
  await target.client.query('UPDATE "tasks" SET "credentialIds"=$1::jsonb WHERE "id"=$2', [
    JSON.stringify(ids),
    taskId,
  ])
}

async function getTaskCredentialIds(taskId: number): Promise<number[]> {
  const row = await target.one<{ credentialIds: number[] }>(
    'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
    [taskId],
  )
  return (row?.credentialIds ?? []).map(Number)
}

async function computerRpc(method: string, params: unknown) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Computer ' + computerToken,
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

describe('parent executor credential delegation', () => {
  beforeEach(async () => {
    await insertCredential({ id: 9001 })
    await setTaskCredentialIds(1, [9001])
    await setTaskCredentialIds(2, [])
    await setTaskCredentialIds(3, [])
  })

  it('authorizes a parent-declared credential on a direct child', async () => {
    const res = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)
    expect(res.response.status).toBe(200)
    expect(res.body).toEqual({ taskId: 2, credentialId: 9001, authorized: true })
    expect(await getTaskCredentialIds(2)).toEqual([9001])
  })

  it('revokes the same grant', async () => {
    await setTaskCredentialIds(2, [9001])
    const res = await agentRpc('task/revokeCredential', { taskId: 2, credentialId: 9001 }, 1)
    expect(res.response.status).toBe(200)
    expect(res.body).toEqual({ taskId: 2, credentialId: 9001, revoked: true })
    expect(await getTaskCredentialIds(2)).toEqual([])
  })

  it('denies a credential not declared on the parent task', async () => {
    await insertCredential({ id: 9002 })
    const res = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9002 }, 1)
    expect(res.response.status).toBe(403)
    expect(res.body.code).toBe('PermissionDenied')
    expect(res.body.message).toBe('该凭证未授权给父任务，不能授权给子任务')
    expect(await getTaskCredentialIds(2)).toEqual([])
  })

  it('denies grandchild and unrelated tasks', async () => {
    for (const taskId of [3, 4]) {
      const res = await agentRpc('task/authorizeCredential', { taskId, credentialId: 9001 }, 1)
      expect(res.response.status, String(taskId)).toBe(403)
      expect(res.body.message).toBe('只有用户、特权执行者或父任务执行者可以授权凭证')
    }
  })

  it('denies the child executor authorizing its own task', async () => {
    const res = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 2)
    expect(res.response.status).toBe(403)
    expect(res.body.message).toBe('只有用户、特权执行者或父任务执行者可以授权凭证')
  })

  it('denies once the parent is closed, executor changed or author removed', async () => {
    await target.client.query(`UPDATE "tasks" SET "status"='closed' WHERE "id"=1`)
    expect(
      (await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)).response
        .status,
    ).toBe(403)

    await target.client.query(`UPDATE "tasks" SET "status"='open',"executorAgentId"=2 WHERE "id"=1`)
    expect(
      (await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)).response
        .status,
    ).toBe(403)

    await target.client.query(
      `UPDATE "tasks" SET "executorAgentId"=1,"agentIds"='[]'::jsonb WHERE "id"=1`,
    )
    expect(
      (await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)).response
        .status,
    ).toBe(403)
  })

  it('rejects a closed child and task-scoped temporary credentials', async () => {
    await target.client.query(`UPDATE "tasks" SET "status"='closed' WHERE "id"=2`)
    const closed = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)
    expect(closed.response.status).toBe(400)
    expect(closed.body.message).toBe('任务已关闭，不能授权凭证')

    await target.client.query(`UPDATE "tasks" SET "status"='open' WHERE "id"=2`)
    await insertCredential({ id: 9003, ownerUserId: null, taskId: 1 })
    await setTaskCredentialIds(1, [9001, 9003])
    const temp = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9003 }, 1)
    expect(temp.response.status).toBe(400)
    expect(temp.body.message).toBe('任务临时凭证创建即授权，不能再次授权')
  })

  it('keeps the privileged executor path intact', async () => {
    await target.client.query(
      `UPDATE "tasks" SET "ownerUserId"=1,"privilegedMode"=true WHERE "id"=1`,
    )
    await setTaskCredentialIds(1, [])
    const res = await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)
    expect(res.response.status).toBe(200)
    expect(await getTaskCredentialIds(2)).toEqual([9001])
  })

  it('exposes the delegated credential in the child execution context', async () => {
    expect(
      (await agentRpc('task/authorizeCredential', { taskId: 2, credentialId: 9001 }, 1)).response
        .status,
    ).toBe(200)
    const context = await computerRpc('daemon/executionContext/get', { sessionId: 2 })
    expect(context.response.status).toBe(200)
    expect((context.body.task as { credentialIds: number[] }).credentialIds).toContain(9001)
    expect(
      (context.body.credentialCatalog as Array<{ credentialId: number }>).map(
        (entry) => entry.credentialId,
      ),
    ).toContain(9001)
  })
})

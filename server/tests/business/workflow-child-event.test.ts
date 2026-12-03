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
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string
let otherHumanToken: string
let otherHumanId: number
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workflow-child-event-'))
  target = await openTestDatabase('workflow_child_event')
  humanToken = await seedHumanSession(target.database, 'workflow-child-event')
  otherHumanToken = await seedHumanSession(target.database, 'workflow-child-event-other')
  otherHumanId = Number((await target.one('SELECT max("id")::int AS id FROM "users"')).id)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Parent Agent$$,1,$$claude$$,1,1),(2,$$Child Agent$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,$$Parent$$,$$open$$,NULL,$$[1]$$::jsonb,1,1,$$developing$$,false,1,1,1), (2,1,$$Child$$,$$open$$,1,$$[2]$$::jsonb,2,2,$$discussing$$,false,1,1,1), (3,1,$$Top$$,$$open$$,NULL,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$ended$$,1,1),(2,2,2,1,$$ended$$,1,1)',
  )
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
  // 非 owner、但能访问任务所属团队的 human：验证 owner 权限没有被放大成「任意 human」。
  const added = await rpc('team/addMember', { teamId: 1, userId: otherHumanId })
  if (!added.response.ok) throw new Error(`failed to seed team member: ${added.response.status}`)
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function rpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function rpcAs(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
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

async function countChildEvents(taskId: number): Promise<number> {
  const row = await target.one(
    'SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=' +
      taskId +
      ' AND "type"=$$child_event$$',
  )
  return Number(row.n)
}

/** 直接插入一张卡，避开附件机械校验；测试只关心审查与通知。 */
async function insertCard(taskId: number, action: string | null, content: string): Promise<number> {
  const row = await target.one(
    `INSERT INTO "taskEvents" ("taskId","type","authorType","authorId","authorTaskId","createdAt","content","workflowAction") VALUES ($1,'comment','agent',2,2,$2,$3,$4) RETURNING "id"`,
    [taskId, Date.now(), content, action],
  )
  if (!row) throw new Error('insert card failed')
  return Number(row.id)
}

async function latestChildEvent() {
  return target.one(
    'SELECT "type","taskId","authorType","authorId","authorTaskId","relatedTaskId","workflowAction","oldStage","newStage","content" FROM "taskEvents" WHERE "taskId"=1 AND "type"=$$child_event$$ ORDER BY "id" DESC LIMIT 1',
  )
}

async function latestAcceptEventId(): Promise<number> {
  const row = await target.one(
    'SELECT "id" FROM "taskEvents" WHERE "taskId"=2 AND "type"=$$reaction$$ ORDER BY "id" DESC LIMIT 1',
  )
  if (!row) throw new Error('accept event not found')
  return Number(row.id)
}

describe('child_event on parent task', () => {
  it('writes child_event with the source event link and wakes the parent executor session', async () => {
    const wakeSpy = vi.spyOn(deps.coordinator, 'wakeTask')
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '同意实施',
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)

    const childEvent = await target.one(
      'SELECT "id" FROM "taskEvents" WHERE "taskId"=2 AND "type"=$$workflow_action$$ ORDER BY "id" DESC LIMIT 1',
    )
    const row = await latestChildEvent()
    expect(row?.type).toBe('child_event')
    expect(row?.taskId).toBe(1)
    expect(row?.authorType).toBe('system')
    expect(row?.authorId).toBeNull()
    expect(row?.authorTaskId).toBeNull()
    expect(row?.relatedTaskId).toBe(2)
    expect(row?.workflowAction).toBe('confirm')
    expect(row?.oldStage).toBe('discussing')
    expect(row?.newStage).toBe('developing')
    expect(row?.content).toBe(
      `[子任务「Child」批准实施：讨论 → 实施](mention://taskevent/2/${childEvent?.id})`,
    )

    const parent = await target.one('SELECT "workflowStage","relatedIds" FROM "tasks" WHERE "id"=1')
    expect(parent?.workflowStage).toBe('developing')
    expect(parent?.relatedIds).toEqual([])

    const session = await target.one('SELECT "desiredState" FROM "sessions" WHERE "id"=1')
    expect(session?.desiredState).toBe('active')

    expect(wakeSpy).toHaveBeenCalledWith(1)
  })

  it('writes a decision child_event when a discussing proposal is accepted without a stage change', async () => {
    const wakeSpy = vi.spyOn(deps.coordinator, 'wakeTask')
    const card = await insertCard(2, 'proposal', '[@boss](mention://user/1) 提案正文')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: card },
      2,
    )
    expect(accepted.response.status).toBe(200)

    const acceptEventId = await latestAcceptEventId()
    const row = await latestChildEvent()
    expect(row?.workflowAction).toBe('accept')
    expect(row?.oldStage).toBe('discussing')
    expect(row?.newStage).toBe('discussing')
    expect(row?.content).toBe(
      `[子任务「Child」提案已通过审查，待批准实施](mention://taskevent/2/${acceptEventId})`,
    )
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2'))?.workflowStage,
    ).toBe('discussing')
    expect(
      (await target.one('SELECT "desiredState" FROM "sessions" WHERE "id"=1'))?.desiredState,
    ).toBe('active')
    expect(wakeSpy).toHaveBeenCalledWith(1)
  })

  it('writes a decision child_event when acceptance is accepted in the acceptance stage', async () => {
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='acceptance' WHERE "id"=2`)
    const card = await insertCard(2, 'acceptance', '[@boss](mention://user/1) 验收正文')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: card },
      2,
    )
    expect(accepted.response.status).toBe(200)

    const acceptEventId = await latestAcceptEventId()
    const row = await latestChildEvent()
    expect(row?.oldStage).toBe('acceptance')
    expect(row?.newStage).toBe('acceptance')
    expect(row?.content).toBe(
      `[子任务「Child」验收已通过审查，待验收通过](mention://taskevent/2/${acceptEventId})`,
    )
  })

  it('keeps the existing stage-change child_event when acceptance is accepted in developing', async () => {
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='developing' WHERE "id"=2`)
    const card = await insertCard(2, 'acceptance', '[@boss](mention://user/1) 验收正文')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: card },
      2,
    )
    expect(accepted.response.status).toBe(200)

    const acceptEventId = await latestAcceptEventId()
    const row = await latestChildEvent()
    expect(row?.oldStage).toBe('developing')
    expect(row?.newStage).toBe('acceptance')
    expect(row?.content).toBe(
      `[子任务「Child」审查通过：实施 → 验收](mention://taskevent/2/${acceptEventId})`,
    )
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2'))?.workflowStage,
    ).toBe('acceptance')
  })

  it('pauses the parent auto-follow-up regardless of unfinished children', async () => {
    // 父任务与子任务互不影响：子任务还在讨论阶段（未收完），验收被接受一样暂停。
    await target.client.query(
      `UPDATE "tasks" SET "workflowStage"='developing', "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5 WHERE "id"=1`,
    )
    const firstCard = await insertCard(1, 'acceptance', '[@boss](mention://user/1) 验收正文')
    await agentRpc(
      'comment/create',
      { taskId: 1, content: '', workflowAction: 'accept', reactionToEventId: firstCard },
      1,
    )
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: null })

    // 停在验收阶段时再次接受（阶段不变、短正文 reaction，作者是执行者本人）同样暂停。
    await target.client.query(`UPDATE "tasks" SET "autoFollowUpLastActivityAt"=5 WHERE "id"=1`)
    const secondCard = await insertCard(1, 'acceptance', '[@boss](mention://user/1) 验收正文')
    await agentRpc(
      'comment/create',
      { taskId: 1, content: '', workflowAction: 'accept', reactionToEventId: secondCard },
      1,
    )
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: null })

    // 子任务状态不影响这个判断：把子任务收完，父任务状态不变（仍是暂停）。
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='done' WHERE "id"=2`)
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: null })
  })

  it('rejects accepting a plain comment without writing a decision child_event', async () => {
    const before = await countChildEvents(1)
    const card = await insertCard(2, null, '普通评论')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: card },
      2,
    )
    expect(accepted.response.status).toBe(400)
    expect(accepted.body.code).toBe('InvalidParams')
    expect(await countChildEvents(1)).toBe(before)
  })

  it('rejects reviewing an old acceptance card in discussing without side effects', async () => {
    const card = await insertCard(2, 'acceptance', '[@boss](mention://user/1) 旧验收卡')
    const accepted = await agentRpc(
      'comment/create',
      { taskId: 2, content: '', workflowAction: 'accept', reactionToEventId: card },
      2,
    )
    expect(accepted.response.status).toBe(409)
    expect(accepted.body.code).toBe('InvalidWorkflowTransition')
    expect(await countChildEvents(1)).toBe(0)
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2'))?.workflowStage,
    ).toBe('discussing')
    const reactions = await target.one(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=2 AND "type"=$$reaction$$',
    )
    expect(Number(reactions?.n)).toBe(0)
  })

  it('does not write child_event when the parent executor performs the child action', async () => {
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const before = await countChildEvents(1)
    const result = await agentRpc('comment/create', {
      taskId: 2,
      content: '代行批准',
      attachmentRefs: [],
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)
    expect(await countChildEvents(1)).toBe(before)
  })

  it('does not write child_event for privileged toggle actions', async () => {
    const before = await countChildEvents(1)
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '开启特权',
      workflowAction: 'enter-privileged',
    })
    expect(result.response.ok).toBe(true)
    expect(await countChildEvents(1)).toBe(before)
    expect(
      (await target.one('SELECT "privilegedMode" FROM "tasks" WHERE "id"=2'))?.privilegedMode,
    ).toBe(true)
  })

  it('does not write child_event for a task without a parent', async () => {
    const result = await rpc('comment/create', {
      taskId: 3,
      content: '顶级任务',
      workflowAction: 'confirm',
    })
    expect(result.response.ok).toBe(true)
    const row = await target.one(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "type"=$$child_event$$',
    )
    expect(Number(row?.n)).toBe(0)
  })

  it('keeps the parent auto-follow-up enabled when a child reaches done', async () => {
    await target.client.query(
      'UPDATE "tasks" SET "autoFollowUpEnabled"=true,"autoFollowUpLastActivityAt"=1 WHERE "id"=1',
    )
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '结束子任务',
      workflowAction: 'end',
    })
    expect(result.response.ok).toBe(true)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'done',
    })
    // child_event 写入父任务流，但子任务 done 不得关掉父任务的自动跟进。
    expect(await countChildEvents(1)).toBe(1)
    expect(await target.one('SELECT "autoFollowUpEnabled" FROM "tasks" WHERE "id"=1')).toEqual({
      autoFollowUpEnabled: true,
    })
  })

  it('denies owner actions to a non-owner human with team access', async () => {
    const result = await rpcAs(
      'comment/create',
      { taskId: 2, content: '我批准', workflowAction: 'confirm' },
      otherHumanToken,
    )
    expect(result.response.status).toBe(403)
    expect(result.body.code).toBe('PermissionDenied')
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).workflowStage,
    ).toBe('discussing')
  })

  it('allows the task owner human to perform owner actions', async () => {
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '同意实施',
      workflowAction: 'confirm',
    })
    expect(result.response.status).toBe(200)
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).workflowStage,
    ).toBe('developing')
  })

  it('allows the parent executor to delegate owner actions on a direct child', async () => {
    const result = await agentRpc('comment/create', {
      taskId: 2,
      content: '代行批准',
      workflowAction: 'confirm',
    })
    expect(result.response.status).toBe(200)
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).workflowStage,
    ).toBe('developing')
  })

  it('allows a privileged executor to perform owner actions on another task', async () => {
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const result = await agentRpc('comment/create', {
      taskId: 3,
      content: '特权代行',
      workflowAction: 'confirm',
    })
    expect(result.response.status).toBe(200)
    expect(
      (await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=3')).workflowStage,
    ).toBe('developing')
  })

  it('falls back to the creator when the task has no owner', async () => {
    // 负责人为空且操作人就是创建人：写前先把创建人补为负责人，再按负责人放行。
    await target.client.query(
      'UPDATE "tasks" SET "ownerUserId"=NULL,"createdByUserId"=1 WHERE "id"=2',
    )
    const result = await rpc('comment/create', {
      taskId: 2,
      content: '创建者批准',
      workflowAction: 'confirm',
    })
    expect(result.response.status).toBe(200)
    expect(
      await target.one('SELECT "ownerUserId","workflowStage" FROM "tasks" WHERE "id"=2'),
    ).toMatchObject({ ownerUserId: 1, workflowStage: 'developing' })
  })
})

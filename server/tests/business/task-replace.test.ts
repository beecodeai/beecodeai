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
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let db: ServerDatabase
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let humanToken: string

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

// 任务 1=发起任务（agent 1 是执行者），2=可替代的重复任务，3=普通任务，4=已关闭的重复任务。
// 凭证 10=团队存活凭证，11=任务 2 的临时凭证，12=已删除团队凭证。
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-replace-'))
  target = await openTestDatabase('task_replace')
  db = target.database
  await target.client.query(
    'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$owner@test$$,$$Owner$$,$$active$$,$$x$$,false,1,1),(2,$$other@test$$,$$Other$$,$$active$$,$$x$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$A$$,1,$$claude$$,1,1),(2,$$B$$,1,$$claude$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "teams" ("id","ownerUserId","name","description","createdAt","updatedAt") VALUES (2,2,$$other team$$,$$$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","teamId","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,1,$$Repo$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1),(2,2,$$OtherRepo$$,$$git$$,$$https://github.com/other/repo.git$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "credentials" ("id","name","teamId","createdAt","updatedAt") VALUES (10,$$team live$$,1,1,1),(12,$$team deleted$$,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "credentials" ("id","name","taskId","createdAt","updatedAt") VALUES (11,$$task scoped$$,2,1,1)`,
  )
  await target.client.query(`UPDATE "credentials" SET "deletedAt"=1 WHERE "id"=12`)
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","relatedIds","credentialIds","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","createdAt","updatedAt") VALUES
      (1,1,$$发起任务$$,$$source$$,$$open$$,$$[1,2]$$::jsonb,1,2,$$discussing$$,false,1,$$[]$$::jsonb,$$[]$$::jsonb,false,NULL,NULL,NULL,$$[]$$::jsonb,1,1),
      (2,1,$$每日巡检$$,$$旧标准$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,$$[]$$::jsonb,$$[10,11,12]$$::jsonb,true,$$FREQ=DAILY;INTERVAL=1$$,1000,2000,$$[1]$$::jsonb,1,1),
      (3,1,$$普通任务$$,$$n$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,$$[]$$::jsonb,$$[]$$::jsonb,false,NULL,NULL,NULL,$$[]$$::jsonb,1,1),
      (4,1,$$已关闭的重复任务$$,$$c$$,$$closed$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,$$[]$$::jsonb,$$[]$$::jsonb,true,$$FREQ=DAILY;INTERVAL=1$$,1000,2000,$$[1]$$::jsonb,1,1),
      (5,2,$$别人团队的重复任务$$,$$other$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,2,$$[]$$::jsonb,$$[]$$::jsonb,true,$$FREQ=DAILY;INTERVAL=1$$,1000,2000,$$[1]$$::jsonb,1,1)`,
  )
  await target.client.query(`UPDATE "tasks" SET "timezone"='Asia/Shanghai' WHERE "id"=2`)
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1),(2,1,2,1,$$active$$,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","createdAt","content") VALUES
      (100,1,'comment',1,'user',1,'开个后续任务'),
      (200,2,'comment',1,'user',1,'别的任务的事件')`,
  )
  await target.client.query(
    `INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,2,0,777,true,1)`,
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  humanToken = await seedHumanSession(target.database, 'replace', { isSuperAdmin: true })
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

async function agentCreate(params: Record<string, unknown>, sessionId = 1) {
  const response = await fetch(`${base}/api/task/create`, {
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

async function humanCreate(params: Record<string, unknown>) {
  const response = await fetch(`${base}/api/task/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

type TaskRow = {
  id: number
  repoId: number
  title: string
  description: string
  status: string
  ownerUserId: number | null
  isRecurring: boolean
  recurrenceRule: string | null
  timezone: string
  dtstart: number | null
  nextRunAt: number | null
  recurringAgentIds: number[]
  relatedIds: number[]
  credentialIds: number[]
  parentTaskId: number | null
  sourceEventId: number | null
}

async function taskRow(id: number) {
  return target.one<TaskRow>(
    `SELECT "id","repoId","title","description","status","ownerUserId","isRecurring","recurrenceRule","timezone","dtstart"::int AS "dtstart","nextRunAt"::int AS "nextRunAt","recurringAgentIds","relatedIds","credentialIds","parentTaskId","sourceEventId" FROM "tasks" WHERE "id"=$1`,
    [id],
  )
}

async function linkedEventIds(taskId: number) {
  return target.query<{ relatedTaskId: number }>(
    `SELECT "relatedTaskId" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='tasks_linked' ORDER BY "id"`,
    [taskId],
  )
}

describe('task create --replace', () => {
  it('creates a replacement for a recurring task from another task and stops the old recurrence', async () => {
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, description: '新的巡检标准', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
    const createdId = Number(body.id)
    expect(createdId).toBeGreaterThan(0)

    // 新任务：沿用调度与协作配置，描述用新的；关联到旧任务。
    expect(await taskRow(createdId)).toMatchObject({
      repoId: 1,
      title: '每日巡检',
      description: '新的巡检标准',
      status: 'open',
      ownerUserId: 1,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
      timezone: 'Asia/Shanghai',
      dtstart: 1000,
      nextRunAt: 2000,
      recurringAgentIds: [1],
      relatedIds: [2],
      credentialIds: [10],
      parentTaskId: null,
      sourceEventId: 100,
    })

    // 旧任务：只停止重复，不关闭、不动本次运行。
    expect(await taskRow(2)).toMatchObject({
      status: 'open',
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      nextRunAt: null,
      recurringAgentIds: [],
    })
    expect((await taskRow(2))?.relatedIds).toContain(createdId)

    // 双向留痕。
    expect(await linkedEventIds(createdId)).toEqual([{ relatedTaskId: 2 }])
    expect(await linkedEventIds(2)).toEqual([{ relatedTaskId: createdId }])

    // 置顶/关注带到新任务。
    expect(
      await target.one<{ pinnedAt: number | null; watching: boolean }>(
        'SELECT "pinnedAt"::int AS "pinnedAt","watching" FROM "taskUserStates" WHERE "userId"=1 AND "taskId"=$1',
        [createdId],
      ),
    ).toEqual({ pinnedAt: 777, watching: true })

    // 旧任务置顶清掉、关注保留。
    expect(
      await target.one<{ pinnedAt: number | null; watching: boolean }>(
        'SELECT "pinnedAt"::int AS "pinnedAt","watching" FROM "taskUserStates" WHERE "userId"=1 AND "taskId"=2',
      ),
    ).toEqual({ pinnedAt: null, watching: true })
  })

  it('keeps the old description and title when they are omitted, and allows overriding the title', async () => {
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, title: '新的巡检标题', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
    expect(await taskRow(Number(body.id))).toMatchObject({
      title: '新的巡检标题',
      description: '旧标准',
    })
  })

  it('rejects a task that is not a recurring task', async () => {
    const { response, body } = await agentCreate(
      { replaceTaskId: 3, description: 'x', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(400)
    expect(body.code).toBe('InvalidParams')
    expect(body.message).toBe('只能替代未关闭的重复任务')
  })

  it('rejects a closed recurring task and a second replacement', async () => {
    const closed = await agentCreate({ replaceTaskId: 4, description: 'x', sourceEventId: 100 }, 1)
    expect(closed.response.status).toBe(400)
    expect(closed.body.message).toBe('只能替代未关闭的重复任务')

    const first = await agentCreate({ replaceTaskId: 2, description: 'v2', sourceEventId: 100 }, 1)
    expect(first.response.status).toBe(200)
    const second = await agentCreate({ replaceTaskId: 2, description: 'v3', sourceEventId: 100 }, 1)
    expect(second.response.status).toBe(400)
    expect(second.body.message).toBe('只能替代未关闭的重复任务')
  })

  it('still enforces the existing source-event anchor rules', async () => {
    const foreign = await agentCreate({ replaceTaskId: 2, description: 'x', sourceEventId: 200 }, 1)
    expect(foreign.response.status).toBe(400)
    expect(foreign.body.code).toBe('TASK_SOURCE_EVENT_INVALID')

    const noAnchor = await agentCreate({ replaceTaskId: 2, description: 'x' }, 1)
    expect(noAnchor.response.status).toBe(400)
    expect(noAnchor.body.code).toBe('InvalidParams')
  })

  it('rejects an agent without create permission on the target repo', async () => {
    const { response, body } = await agentCreate(
      { replaceTaskId: 5, description: 'x', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(403)
    expect(body.code).toBe('PermissionDenied')
  })

  it('lets a human replace without a source event and copies the owner', async () => {
    const { response, body } = await humanCreate({ replaceTaskId: 2, description: 'human v2' })
    expect(response.status).toBe(200)
    const created = await taskRow(Number(body.id))
    expect(created).toMatchObject({
      description: 'human v2',
      ownerUserId: 1,
      isRecurring: true,
      nextRunAt: 2000,
      sourceEventId: null,
      relatedIds: [2],
    })
  })

  it('inherits the current executor/reviewer as the new series', async () => {
    // 旧实例被触发过：有成员和角色，系列仍是创建时的 [1]。
    await target.client.query(
      `UPDATE "tasks" SET "agentIds"='[1,2]'::jsonb, "executorAgentId"=1, "reviewerAgentId"=2, "workflowStage"='developing' WHERE "id"=2`,
    )
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, description: 'v2', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
    expect(await taskRow(Number(body.id))).toMatchObject({
      isRecurring: true,
      recurringAgentIds: [1, 2],
      nextRunAt: 2000,
    })
  })

  it('falls back to the old series when the instance has no roles', async () => {
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, description: 'v2', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
    expect(await taskRow(Number(body.id))).toMatchObject({ recurringAgentIds: [1] })
  })

  it('dedupes a single agent that holds both roles', async () => {
    await target.client.query(
      `UPDATE "tasks" SET "agentIds"='[1]'::jsonb, "executorAgentId"=1, "reviewerAgentId"=1 WHERE "id"=2`,
    )
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, description: 'v2', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
    expect(await taskRow(Number(body.id))).toMatchObject({ recurringAgentIds: [1] })
  })

  it('rejects a replacement whose source series is empty', async () => {
    // 执行者被删除后系列清空并暂停：替代不能建出永不触发的任务。
    await target.client.query(`UPDATE "tasks" SET "recurringAgentIds"='[]'::jsonb WHERE "id"=2`)
    const { response, body } = await agentCreate(
      { replaceTaskId: 2, description: 'v2', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(400)
    expect(body.message).toBe('被替代任务没有默认智能体；先给它设置默认智能体，再替代')
  })

  it('rejects parameters that a replacement cannot change', async () => {
    const rejected: Record<string, unknown>[] = [
      { teamId: 1 },
      { repoId: 1 },
      { parentTaskId: 1 },
      { isRecurring: true },
      { recurrenceRule: 'FREQ=DAILY;INTERVAL=2' },
      { dtstart: 1000 },
      { timezone: 'UTC' },
      { recurringAgentIds: [1] },
      { agentChanges: [{ action: 'assign_agent', agentId: 1 }] },
    ]
    for (const patch of rejected) {
      const { response, body } = await agentCreate(
        { replaceTaskId: 2, description: 'v2', sourceEventId: 100, ...patch },
        1,
      )
      expect(response.status, JSON.stringify(patch)).toBe(400)
      expect(body.message).toBe(
        '替代重复任务时只能改标题和描述；团队、代码库、父任务、重复规则、时区、默认智能体、成员或职责都不要传',
      )
    }
    // 旧任务没有被替代，仍可正常使用。
    expect(await taskRow(2)).toMatchObject({ isRecurring: true })
  })

  it('points a running recurring task at --replace when its description is updated', async () => {
    // 进行中（有 Agent）：描述冻结；重复任务要直接给出替代入口。
    await target.client.query(
      `UPDATE "tasks" SET "agentIds"='[1]'::jsonb, "executorAgentId"=1 WHERE "id"=2`,
    )
    const response = await fetch(`${base}/api/task/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
      body: JSON.stringify({ id: 2, description: '新标准' }),
    })
    const body = (await response.json()) as Record<string, unknown>
    expect(response.status).toBe(400)
    expect(String(body.message ?? body.error)).toBe(
      '任务已开始运行，设置不可修改；改重复任务的描述用 task create --replace 2 替代',
    )
  })

  it('still allows title and description on a replacement', async () => {
    const { response } = await agentCreate(
      { replaceTaskId: 2, title: '新标题', description: 'v2', sourceEventId: 100 },
      1,
    )
    expect(response.status).toBe(200)
  })
})

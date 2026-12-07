/**
 * 已关闭任务的评论写入边界（任务 45575）：
 * 普通 Agent 写进已关闭任务的评论没人处理，只会变成死信；负责人权限（负责人本人 /
 * 特权执行者 / 直属父 executor）仍可补充说明，人类账号行为不变。
 *
 * 任务 1 是作者任务（open，executor=agent 1），任务 2 是 closed 任务，
 * 任务 3 是挂在任务 1 下的 closed 子任务。
 */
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
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let api: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let tokenU1: string
let tokenU2: string

const c1Token = '1.' + 'A'.repeat(43)
/** 任务 2 关闭前的评论：轻回复必须挂在一条已存在的事件上。 */
const CLOSED_TASK_EVENT_ID = 100

async function userIdByLabel(label: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    [label + '-%'],
  )
  if (!row) throw new Error('missing user ' + label)
  return Number(row.id)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'comment-closed-task-'))
  target = await openTestDatabase('comment_closed_task')
  tokenU1 = await seedHumanSession(target.database, 'cct-u1', { isSuperAdmin: true })
  tokenU2 = await seedHumanSession(target.database, 'cct-u2')
  const u1 = await userIdByLabel('cct-u1')
  const u2 = await userIdByLabel('cct-u2')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,'C1',$2,1,1)`,
    [u1, computerTokenHash(c1Token)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'A1',1,'claude',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES (1,$1,1,1),(1,$2,1,1)`,
    [u1, u2],
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","teamId","createdAt","updatedAt") VALUES (1,'repo-one','git','https://github.com/acme/one.git',1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","parentTaskId","createdAt","updatedAt") VALUES
      (1,1,'T1-open','open','[1]'::jsonb,1,1,'discussing',false,$1,null,1,1),
      (2,1,'T2-closed','closed','[1]'::jsonb,1,1,'done',false,$1,null,1,1),
      (3,1,'T3-closed-child','closed','[1]'::jsonb,1,1,'done',false,$1,1,1,1)`,
    [u1],
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","content","createdAt") VALUES ($1,2,'comment',1,'user','关闭前的说明',1)`,
    [CLOSED_TASK_EVENT_ID],
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1)`,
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

async function agentRpc(method: string, params: unknown) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Computer ' + c1Token,
      'x-beecodeai-caller-session-id': '1',
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function commentCount(taskId: number): Promise<number> {
  const row = await target.one<{ count: number }>(
    `SELECT count(*)::int AS count FROM "taskEvents" WHERE "taskId"=$1 AND "type" IN ('comment','reaction')`,
    [taskId],
  )
  return Number(row?.count ?? 0)
}

describe('已关闭任务的评论写入', () => {
  it('普通 Agent 评论已关闭任务：409，不落库', async () => {
    const before = await commentCount(2)
    const { response, body } = await agentRpc('comment/create', {
      taskId: 2,
      content: '给已关闭任务补一条评论',
    })
    expect(response.status).toBe(409)
    expect(body.code).toBe('TaskClosed')
    expect(body.message).toBe('评论不能发给已关闭的任务')
    expect(await commentCount(2)).toBe(before)
  })

  it('普通 Agent 轻回复已关闭任务：同样 409', async () => {
    const before = await commentCount(2)
    const { response, body } = await agentRpc('comment/create', {
      taskId: 2,
      content: '收到',
      reactionToEventId: CLOSED_TASK_EVENT_ID,
    })
    expect(response.status).toBe(409)
    expect(body.code).toBe('TaskClosed')
    expect(await commentCount(2)).toBe(before)
  })

  it('特权执行者评论已关闭任务：放行', async () => {
    const entered = await humanRpc(
      'comment/create',
      { taskId: 1, content: '开启特权', workflowAction: 'enter-privileged' },
      tokenU1,
    )
    expect(entered.response.status).toBe(200)
    const { response, body } = await agentRpc('comment/create', {
      taskId: 2,
      content: '特权执行者补充说明',
    })
    expect(response.status).toBe(200)
    expect(body.created).toBe(true)
    expect(await commentCount(2)).toBe(2)
  })

  it('直属父任务的执行者评论已关闭子任务：放行', async () => {
    const { response, body } = await agentRpc('comment/create', {
      taskId: 3,
      content: '父任务执行者补充说明',
    })
    expect(response.status).toBe(200)
    expect(body.created).toBe(true)
    expect(await commentCount(3)).toBe(1)
  })

  it('人类评论已关闭任务：行为不变', async () => {
    const { response, body } = await humanRpc(
      'comment/create',
      { taskId: 2, content: '负责人补充说明' },
      tokenU2,
    )
    expect(response.status).toBe(200)
    expect(body.created).toBe(true)
    expect(await commentCount(2)).toBe(2)
  })
})

import { afterEach, beforeEach, expect, it } from 'vitest'
import type { DaemonTransport } from '../../src/daemon-client.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { briefingDueHandler } from '../../src/task-briefing-routes.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

const TASK = 1

beforeEach(async () => {
  target = await openTestDatabase('task_briefing_due')
  await target.client.query(
    `INSERT INTO "users" ("id","account","displayName","passwordHash","isSuperAdmin","status","createdAt","updatedAt")
       VALUES (1,'owner@example.test','owner','x',false,'active',1,1),(2,'other@example.test','other','x',false,'active',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "users" ("id","account","displayName","passwordHash","isSuperAdmin","status","createdAt","updatedAt")
       VALUES (3,'disabled@example.test','disabled','x',false,'disabled',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt")
       VALUES (1,'R','git','https://github.com/x/y.git',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","teamId","title","status","workflowStage","createdAt","updatedAt")
       VALUES (1,1,1,'t','open','discussing',1,1),(2,1,1,'closed','closed','done',1,1),(3,1,1,'done','open','done',1,1)`,
  )
  await target.client.query(
    `UPDATE "tasks" SET "executorAgentId"=1,"reviewerAgentId"=1 WHERE "id"=1`,
  )
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","lastSeenAt","createdAt","updatedAt","lastReportSeq")
       VALUES (1,1,'c1',$1::bigint,1,1,0),(2,1,'c2',$1::bigint,1,1,0),(3,1,'c3',$1::bigint,1,1,0)`,
    [Date.now()],
  )
})

afterEach(async () => {
  await target.cleanup()
})

interface SessionSeed {
  id: number
  taskId?: number
  computerId?: number
  lastStatus?: string
  desiredState?: string
}

async function seedSession(seed: SessionSeed) {
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","createdAt","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,1,1)`,
    [
      seed.id,
      seed.taskId ?? TASK,
      seed.id,
      seed.computerId ?? 1,
      seed.desiredState ?? 'active',
      seed.lastStatus ?? 'idle',
    ],
  )
}

async function seedEvent(input: {
  id: number
  type?: string
  authorType?: string
  content?: string | null
  workflowAction?: string | null
  reactionToEventId?: number | null
  taskId?: number
}) {
  await target.client.query(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorType","content","workflowAction","reactionToEventId","createdAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,1)`,
    [
      input.id,
      input.taskId ?? TASK,
      input.type ?? 'comment',
      input.authorType ?? 'agent',
      input.content ?? null,
      input.workflowAction ?? null,
      input.reactionToEventId ?? null,
    ],
  )
}

/** 直接 @ 用户的呈报评论。 */
function briefingComment(userId = 1) {
  return `[@boss](mention://user/${userId}) 呈报`
}

/** 最后一条用户事件；H 从现在开始算。 */
async function seedHuman(id = 100) {
  await seedEvent({ id, authorType: 'user', content: '用户发言' })
}

function ctx(options: { computerId?: number; reachable?: number[] } = {}): HandlerCtx {
  const reachable = new Set(options.reachable ?? [1, 2, 3])
  const daemonTransport = {
    isReachable: (computerId: number) => reachable.has(Number(computerId)),
  } as unknown as DaemonTransport
  return {
    requestId: 'r',
    deps: { db: target.database, daemonTransport },
    computerPrincipal: { computerId: options.computerId ?? 1, ownerIsReadOnly: false },
  } as unknown as HandlerCtx
}

async function call(options?: Parameters<typeof ctx>[0], sessionId = 1) {
  return briefingDueHandler(ctx(options), { sessionId }) as Promise<{
    due: boolean
    state: string
    reminder: string | null
    briefingEventId: number | null
    humanEventId: number
    commentsSinceBriefing: number
  }>
}

it('reports missing when the round has no briefing yet', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: '普通评论，没有 @ 用户' })
  await expect(call()).resolves.toEqual({
    due: true,
    state: 'missing',
    reminder: 'report',
    briefingEventId: null,
    humanEventId: 100,
    commentsSinceBriefing: 0,
  })
})

it('counts only direct @ mentions as a briefing', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  // 普通引用不算呈报。
  await seedEvent({ id: 101, content: '[boss](mention://user/1) 不是 @' })
  await expect(call()).resolves.toMatchObject({ state: 'missing' })
  await seedEvent({ id: 102, content: briefingComment() })
  await expect(call()).resolves.toMatchObject({
    state: 'reviewing',
    briefingEventId: 102,
  })
})

it('does not count a briefing that only @ a disabled user', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment(3) })
  await expect(call()).resolves.toMatchObject({ state: 'missing', briefingEventId: null })
})

it('reports reviewing while the briefing is unreviewed and has <3 comments', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({ id: 102, content: '第一次审查意见' })
  await expect(call()).resolves.toEqual({
    due: true,
    state: 'reviewing',
    reminder: 'review',
    briefingEventId: 101,
    humanEventId: 100,
    commentsSinceBriefing: 1,
  })
})

it('ignores non-comment events when measuring distance', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({ id: 102, type: 'reaction', content: '' })
  await seedEvent({ id: 103, type: 'pull_request_merged', content: '' })
  await seedEvent({ id: 104, type: 'workflow_action', workflowAction: 'confirm' })
  await expect(call()).resolves.toMatchObject({ state: 'reviewing', commentsSinceBriefing: 0 })
})

it('settles an accepted briefing with fewer than 3 comments', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({
    id: 102,
    content: '审查通过',
    workflowAction: 'accept',
    reactionToEventId: 101,
  })
  await expect(call()).resolves.toEqual({
    due: false,
    state: 'settled',
    reminder: null,
    briefingEventId: 101,
    humanEventId: 100,
    commentsSinceBriefing: 1,
  })
})

it('treats an accept reaction without content as a review too', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({
    id: 102,
    type: 'reaction',
    content: '',
    workflowAction: 'accept',
    reactionToEventId: 101,
  })
  await expect(call()).resolves.toMatchObject({ state: 'settled', commentsSinceBriefing: 0 })
})

it('requires rework once the briefing is followed by 3 comments, even if accepted', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({
    id: 102,
    content: '审查通过',
    workflowAction: 'accept',
    reactionToEventId: 101,
  })
  await seedEvent({ id: 103, content: '补充一' })
  await seedEvent({ id: 104, content: '补充二' })
  await expect(call()).resolves.toEqual({
    due: true,
    state: 'rework',
    reminder: 'report',
    briefingEventId: 101,
    humanEventId: 100,
    commentsSinceBriefing: 3,
  })
})

it('requires rework after a reject even with a single comment', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({
    id: 102,
    content: '退回原因',
    workflowAction: 'reject',
    reactionToEventId: 101,
  })
  await expect(call()).resolves.toMatchObject({ state: 'rework', commentsSinceBriefing: 1 })
})

it('takes the newest review when accept and reject both exist', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({ id: 102, content: '退回', workflowAction: 'reject', reactionToEventId: 101 })
  await seedEvent({
    id: 103,
    content: '再次审查通过',
    workflowAction: 'accept',
    reactionToEventId: 101,
  })
  await expect(call()).resolves.toMatchObject({ state: 'settled' })
})

it('uses only the newest briefing of the round', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({ id: 102, content: briefingComment() })
  await expect(call()).resolves.toMatchObject({ briefingEventId: 102, state: 'reviewing' })
})

it('starts a new round after a user comment and ignores older briefings', async () => {
  await seedSession({ id: 1 })
  await seedEvent({ id: 99, authorType: 'user', content: '旧发言' })
  await seedEvent({ id: 100, content: briefingComment() })
  await seedEvent({ id: 101, authorType: 'user', content: '新发言' })
  await expect(call()).resolves.toMatchObject({
    state: 'missing',
    reminder: 'report',
    briefingEventId: null,
    humanEventId: 101,
  })
})

it('does not start a new round on a user reaction', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })
  await seedEvent({ id: 102, type: 'reaction', authorType: 'user', content: '' })
  await expect(call()).resolves.toMatchObject({ state: 'reviewing', humanEventId: 100 })
})

it('suppresses the reminder while another agent is still running on a reachable computer', async () => {
  await seedSession({ id: 1 })
  await seedSession({ id: 2, computerId: 2, lastStatus: 'turn_running' })
  await seedHuman(100)
  await expect(call({ reachable: [1, 2] })).resolves.toMatchObject({ due: false, state: 'missing' })
})

it('ignores other sessions that are idle, ended, or on an unreachable computer', async () => {
  await seedSession({ id: 1 })
  await seedSession({ id: 2, computerId: 2, lastStatus: 'turn_running' })
  await seedSession({ id: 3, computerId: 3, lastStatus: 'turn_running' })
  await seedSession({ id: 4, computerId: 1, lastStatus: 'idle' })
  await seedSession({ id: 5, computerId: 1, lastStatus: 'ended' })
  await seedSession({ id: 6, computerId: 1, lastStatus: 'turn_running', desiredState: 'ended' })
  await seedHuman(100)
  // 只有 computer 2 在跑且可达；computer 3 不可达。
  await expect(call({ reachable: [1, 2] })).resolves.toMatchObject({ due: false })
  await expect(call({ reachable: [1] })).resolves.toMatchObject({ due: true })
})

it('never reminds on a closed task or a done stage', async () => {
  await seedSession({ id: 1, taskId: 2 })
  await seedSession({ id: 2, taskId: 3 })
  await seedEvent({ id: 100, taskId: 2, authorType: 'user', content: 'x' })
  await seedEvent({ id: 101, taskId: 3, authorType: 'user', content: 'x' })
  await expect(call({}, 1)).resolves.toMatchObject({ due: false, state: 'settled' })
  await expect(call({}, 2)).resolves.toMatchObject({ due: false, state: 'settled' })
})

it('rejects a session that belongs to another computer', async () => {
  await seedSession({ id: 1, computerId: 2 })
  await expect(call({ computerId: 1 })).rejects.toMatchObject({ code: 'ComputerIdentityMismatch' })
})

it('rejects an unknown session', async () => {
  await expect(call({}, 999)).rejects.toMatchObject({ code: 'SessionNotFound' })
})

it('rejects a request without a computer principal', async () => {
  await seedSession({ id: 1 })
  const noPrincipal = {
    requestId: 'r',
    deps: { db: target.database, daemonTransport: { isReachable: () => true } },
  } as unknown as HandlerCtx
  await expect(briefingDueHandler(noPrincipal, { sessionId: 1 })).rejects.toMatchObject({
    code: 'CredentialMissing',
  })
})

async function setRoles(executor: number | null, reviewer: number | null) {
  await target.client.query(
    `UPDATE "tasks" SET "executorAgentId"=$1,"reviewerAgentId"=$2 WHERE "id"=1`,
    [executor, reviewer],
  )
}

it('tells the executor to brief and everyone else to remind the executor', async () => {
  await setRoles(1, 2)
  await seedSession({ id: 1 })
  await seedSession({ id: 2 })
  await seedSession({ id: 3 })
  await seedHuman(100)

  await expect(call({}, 1)).resolves.toMatchObject({ state: 'missing', reminder: 'report' })
  await expect(call({}, 2)).resolves.toMatchObject({ state: 'missing', reminder: 'ask-executor' })
  await expect(call({}, 3)).resolves.toMatchObject({ state: 'missing', reminder: 'ask-executor' })
})

it('tells the reviewer to review and everyone else to remind the reviewer', async () => {
  await setRoles(1, 2)
  await seedSession({ id: 1 })
  await seedSession({ id: 2 })
  await seedSession({ id: 3 })
  await seedHuman(100)
  await seedEvent({ id: 101, content: briefingComment() })

  await expect(call({}, 2)).resolves.toMatchObject({ state: 'reviewing', reminder: 'review' })
  await expect(call({}, 1)).resolves.toMatchObject({ state: 'reviewing', reminder: 'ask-reviewer' })
  await expect(call({}, 3)).resolves.toMatchObject({ state: 'reviewing', reminder: 'ask-reviewer' })
})

it('falls back to the reviewer as the owner when the task has no executor', async () => {
  await setRoles(null, 2)
  await seedSession({ id: 2 })
  await seedHuman(100)

  await expect(call({}, 2)).resolves.toMatchObject({ state: 'missing', reminder: 'report' })
})

it('does not remind anyone when the task has neither executor nor reviewer', async () => {
  await setRoles(null, null)
  await seedSession({ id: 1 })
  await seedHuman(100)

  await expect(call()).resolves.toMatchObject({ state: 'missing', due: false, reminder: null })
})

it('system 团队（自检任务）不发收口提醒，直接 settled', async () => {
  await target.client.query(`UPDATE "teams" SET "isSystem"=true WHERE "id"=1`)
  await seedSession({ id: 1 })
  await seedHuman(100)

  await expect(call()).resolves.toEqual({
    due: false,
    state: 'settled',
    reminder: null,
    briefingEventId: null,
    humanEventId: 0,
    commentsSinceBriefing: 0,
  })
})

it('普通团队的同形任务仍照常提醒，豁免只对 system 团队生效', async () => {
  await seedSession({ id: 1 })
  await seedHuman(100)

  await expect(call()).resolves.toMatchObject({ due: true, state: 'missing', reminder: 'report' })
})

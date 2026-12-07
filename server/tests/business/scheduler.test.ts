import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { DaemonClient } from '../../src/daemon-client.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { triggerRecurringOccurrence, triggerRecurringTask } from '../../src/recurring-task.js'
import { Scheduler } from '../../src/scheduler.js'
import { SessionCoordinator } from '../../src/session-coordinator.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import {
  clearTestDaemonEndpoint,
  createTestDaemonTransport,
  setTestDaemonEndpoint,
} from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let now: number
let wakes: number[]
let committedChanges: CommittedChangePublisher
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'scheduler-'))
  target = await openTestDatabase('scheduler')
  db = target.database
  now = 1_000_000
  wakes = []
  committedChanges = new CommittedChangePublisher(
    new GlobalEventPublisher(),
    new TaskEventPublisher(),
  )
  await target.client.query(`
    INSERT INTO "computers" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (1,1,'C',1,1);
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1),(2,'Agent 2',1,'claude',1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/x/y.git',1,1);
  `)
  await target.syncIdentities()
})
afterEach(async () => {
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
function scheduler() {
  return new Scheduler(db.orm, {
    now: () => now,
    wakeTask: (id) => wakes.push(id),
    enqueueTask: (id) => wakes.push(id),
    autoFollowUpMs: 100,
    committedChanges,
  })
}
async function until(check: () => boolean, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('condition timeout')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
async function task(autoFollowUpEnabled: boolean) {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","autoFollowUpEnabled","createdAt","updatedAt") VALUES (1,1,'T','open','[1]'::jsonb,1,$1,1,1)`,
    [autoFollowUpEnabled],
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  await target.syncIdentities()
}

it('triggers a due recurring Task once with canonical applied membership and role Events', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'[1]'::jsonb,1,1)`,
  )
  await target.syncIdentities()
  const s = scheduler()
  await s.tick()
  await s.tick()
  expect(
    await target.query('SELECT "type","agentChanges" FROM "taskEvents" ORDER BY "id"'),
  ).toEqual([
    {
      type: 'task_triggered',
      agentChanges: [
        { action: 'assign_agent', agentId: 1 },
        { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 1 },
        { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 1 },
      ],
    },
  ])
  expect(
    await target.one(
      'SELECT "agentIds","executorAgentId","reviewerAgentId","workflowStage","lastTriggeredAt"::float8 AS "lastTriggeredAt","nextRunAt"::float8 AS "nextRunAt" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({
    agentIds: [1],
    executorAgentId: 1,
    reviewerAgentId: 1,
    workflowStage: 'developing',
    lastTriggeredAt: now,
    nextRunAt: 1010000,
  })
  expect(await target.one('SELECT "desiredState" FROM "sessions" WHERE "taskId"=1')).toEqual({
    desiredState: 'active',
  })
  expect(wakes).toEqual([1])
})

it('rolls a triggered recurring Task into a new instance when the next occurrence is due', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","lastTriggeredAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,950000,'[1]'::jsonb,'[1]'::jsonb,1,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  // 创建者记录在上一个实例的 task_created 事件上；继任实例沿用这个作者。
  await target.client.query(
    `INSERT INTO "taskEvents" ("taskId","type","authorType","authorId","authorTaskId","createdAt") VALUES (1,'task_created','user',7,NULL,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  const tasks = await target.query(
    'SELECT "id","status","isRecurring","relatedIds","lastTriggeredAt"::float8 AS "lastTriggeredAt","nextRunAt"::float8 AS "nextRunAt","agentIds","executorAgentId","reviewerAgentId","workflowStage" FROM "tasks" ORDER BY "id"',
  )
  const nextId = Number((tasks[1] as { id: number } | undefined)?.id)
  expect(nextId).toBeGreaterThan(1)
  expect(tasks).toEqual([
    {
      id: 1,
      status: 'closed',
      isRecurring: false,
      relatedIds: [nextId],
      lastTriggeredAt: 950000,
      nextRunAt: null,
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
      workflowStage: 'discussing',
    },
    {
      id: nextId,
      status: 'open',
      isRecurring: true,
      relatedIds: [1],
      lastTriggeredAt: now,
      nextRunAt: 1010000,
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
      workflowStage: 'developing',
    },
  ])
  expect(await target.query('SELECT "taskId","type" FROM "taskEvents" ORDER BY "id"')).toEqual([
    { taskId: 1, type: 'task_created' },
    { taskId: 1, type: 'task_closed' },
    { taskId: nextId, type: 'task_created' },
    { taskId: 1, type: 'tasks_linked' },
    { taskId: nextId, type: 'tasks_linked' },
    { taskId: nextId, type: 'task_triggered' },
  ])
  expect(
    await target.one(
      `SELECT "content" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='task_triggered'`,
      [nextId],
    ),
  ).toEqual({
    content:
      '提示：先检查[上一任务实例](mention://task/1)的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；',
  })
  expect(
    await target.query(
      `SELECT "authorType","authorId","authorTaskId" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='task_created'`,
      [nextId],
    ),
  ).toEqual([{ authorType: 'user', authorId: 7, authorTaskId: null }])
  expect(wakes).toEqual([1, nextId])
})

it('keeps the Agent creator when rolling a recurring Task into a new instance', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","lastTriggeredAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,950000,'[1]'::jsonb,'[1]'::jsonb,1,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("taskId","type","authorType","authorId","authorTaskId","createdAt") VALUES (1,'task_created','agent',2,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  const next = await target.one<{ id: number }>(
    `SELECT "id" FROM "tasks" WHERE "status"='open' ORDER BY "id" DESC LIMIT 1`,
  )
  expect(
    await target.query(
      `SELECT "authorType","authorId","authorTaskId" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='task_created'`,
      [next.id],
    ),
  ).toEqual([{ authorType: 'agent', authorId: 2, authorTaskId: 1 }])
})

it('keeps the system author when the previous instance has no creation Event', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","lastTriggeredAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,950000,'[1]'::jsonb,'[1]'::jsonb,1,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  const next = await target.one<{ id: number }>(
    `SELECT "id" FROM "tasks" WHERE "status"='open' ORDER BY "id" DESC LIMIT 1`,
  )
  expect(
    await target.query(
      `SELECT "authorType","authorId","authorTaskId" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='task_created'`,
      [next.id],
    ),
  ).toEqual([{ authorType: 'system', authorId: null, authorTaskId: null }])
})
it('delivers stop to the closed source Session and ensure to the new instance', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","lastTriggeredAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,950000,'[1]'::jsonb,'[1]'::jsonb,1,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  await target.syncIdentities()

  const requests: Array<{ path: string; body: Record<string, unknown> }> = []
  const daemon = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = (chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) : {}) as Record<
      string,
      unknown
    >
    const path = request.url ?? ''
    requests.push({ path, body })
    response.setHeader('content-type', 'application/json')
    if (path === '/api/daemon/session/stop') {
      response.end(JSON.stringify({ status: 'stopped' }))
    } else if (path === '/api/daemon/session/ensure') {
      response.end(
        JSON.stringify({ status: 'accepted', lastStatus: 'preparing', disposition: 'started' }),
      )
    } else if (path === '/api/daemon/session/eventsAvailable') {
      response.end(JSON.stringify({ status: 'accepted' }))
    } else {
      response.statusCode = 404
      response.end(JSON.stringify({ code: 'MethodNotFound', message: 'unexpected request' }))
    }
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const address = daemon.address()
  if (!address || typeof address === 'string') throw new Error('missing daemon address')
  setTestDaemonEndpoint(1, `http://127.0.0.1:${address.port}`)

  const coordinator = new SessionCoordinator(
    db.orm,
    new DaemonClient({ transport: createTestDaemonTransport(db), timeoutMs: 1_000 }),
    5,
    20,
  )
  const s = new Scheduler(db.orm, {
    now: () => now,
    wakeTask: () => undefined,
    enqueueTask: (id) => coordinator.enqueueTask(id),
    autoFollowUpMs: 100,
    committedChanges,
  })
  try {
    await s.tick()
    const nextId = Number((await target.one('SELECT max("id")::int AS "id" FROM "tasks"'))?.id)
    await until(
      () =>
        requests.some(
          (request) =>
            request.path === '/api/daemon/session/stop' &&
            request.body.sessionId === 1 &&
            request.body.reason === 'task_lifecycle',
        ) &&
        requests.some(
          (request) =>
            request.path === '/api/daemon/session/ensure' &&
            request.body.taskId === nextId &&
            request.body.agentId === 1,
        ),
    )
    expect(requests).toContainEqual({
      path: '/api/daemon/session/stop',
      body: { sessionId: 1, reason: 'task_lifecycle' },
    })
    expect(
      requests.filter(
        (request) => request.path === '/api/daemon/session/ensure' && request.body.sessionId === 1,
      ),
    ).toEqual([])
  } finally {
    await coordinator.stop()
    clearTestDaemonEndpoint(1)
    await new Promise<void>((resolve) => daemon.close(() => resolve()))
  }
})

it('triggers a never-triggered recurring Task in place even when an Agent is already assigned', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'[1]'::jsonb,'[1]'::jsonb,1,1,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','idle',1,1,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  expect(await target.one('SELECT count(*)::int AS n FROM "tasks"')).toEqual({ n: 1 })
  expect(
    await target.one(
      'SELECT "status","agentIds","lastTriggeredAt"::float8 AS "lastTriggeredAt","nextRunAt"::float8 AS "nextRunAt","workflowStage" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({
    status: 'open',
    agentIds: [1],
    lastTriggeredAt: now,
    nextRunAt: 1010000,
    workflowStage: 'developing',
  })
  expect(await target.query('SELECT "taskId","type" FROM "taskEvents" ORDER BY "id"')).toEqual([
    { taskId: 1, type: 'task_triggered' },
  ])
  expect(wakes).toEqual([1])
})

it('resets an explicit non-discussing stage when a never-triggered recurring occurrence fires', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","workflowStage","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'[1]'::jsonb,'[1]'::jsonb,1,1,'reviewing',1,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=1')).toEqual({
    workflowStage: 'developing',
  })
})

it('rejects a stale recurring Agent that has been soft deleted', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurringAgentIds","createdAt","updatedAt") VALUES (1,1,'T','open',true,'[1]'::jsonb,1,1)`,
  )
  await target.client.query('UPDATE "agents" SET "deletedAt"=2 WHERE "id"=1')
  await expect(
    committedChanges.transaction(db.orm, (tx, changes) =>
      triggerRecurringTask(tx, changes, 1, now, {
        type: 'user',
        id: null,
        taskId: null,
      }),
    ),
  ).rejects.toMatchObject({ code: 'ObjectNotFound' })
})

it('skips a busy recurring occurrence and advances without emitting an Event', async () => {
  await target.client.query(`
    INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'[1]'::jsonb,'[1]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','turn_running',1,1,1);
  `)
  await scheduler().tick()
  expect(await target.one('SELECT count(*)::int AS n FROM "taskEvents"')).toEqual({ n: 0 })
  expect(
    await target.one(
      'SELECT "nextRunAt"::float8 AS "nextRunAt","workflowStage" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({ nextRunAt: 1010000, workflowStage: 'discussing' })
})

it('emits durable auto-follow-ups and uses their activity projection for the interval', async () => {
  await task(true)
  await target.client.query('UPDATE "tasks" SET "autoFollowUpLastActivityAt"=$1 WHERE "id"=1', [
    now - 101,
  ])
  await scheduler().tick()
  await scheduler().tick()
  let rows = await target.query(
    `SELECT "type","content" FROM "taskEvents" WHERE "type"='auto_follow_up'`,
  )
  expect(rows).toEqual([
    {
      type: 'auto_follow_up',
      content:
        '请执行者按系统提示词的要求和标准向用户完整呈报进展或阻塞，并继续推进任务。当前是讨论阶段，若你判断自己没有任何可继续推进的事，请先自查核实一遍：确认自己的交付合格、呈报内容合格，确实没有还能做的事，只剩负责人处理；那就提交提案。',
    },
  ])
  expect(rows[0]?.content).toContain('请执行者按系统提示词的要求和标准向用户完整呈报进展或阻塞')
  expect(rows[0]?.content).toContain('当前是讨论阶段')
  expect(rows[0]?.content).toContain('那就提交提案')
  expect(rows[0]?.content).toContain('呈报内容合格')
  expect(rows[0]?.content).toContain('若你判断自己没有任何可继续推进的事')
  expect(rows[0]?.content).toContain('确认自己的交付合格')
  expect(rows[0]?.content).toContain('确实没有还能做的事')
  expect(rows[0]?.content).toContain('只剩负责人处理')
  expect(rows[0]?.content).not.toContain('关闭自动跟进')
  expect(rows[0]?.content).not.toContain('mention://agent/')
  expect(rows[0]?.content).not.toContain('beecodeai task auto-follow-up')
  expect(
    await target.one(
      'SELECT "autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({ autoFollowUpLastActivityAt: now })

  now += 101
  await scheduler().tick()
  rows = await target.query(
    `SELECT "type","content" FROM "taskEvents" WHERE "type"='auto_follow_up'`,
  )
  expect(rows).toHaveLength(2)
  expect(wakes).toEqual([1, 1])

  for (const [stage, label, action] of [
    ['developing', '实施', '实施完成就提交验收，无法实施就提案回讨论'],
    ['acceptance', '验收', '用户的评论处理完或交付有更新，就重新提交验收'],
  ] as const) {
    now += 101
    await target.client.query('UPDATE "tasks" SET "workflowStage"=$1 WHERE "id"=1', [stage])
    await scheduler().tick()
    const [latest] = await target.query(
      `SELECT "content" FROM "taskEvents" WHERE "type"='auto_follow_up' ORDER BY "id" DESC LIMIT 1`,
    )
    expect(latest?.content).toContain(`当前是${label}阶段`)
    expect(latest?.content).toContain(action)
  }
})

it('closing a recurring instance atomically creates and links an empty next instance', async () => {
  await target.client.query(`
    INSERT INTO "credentials" ("id","name","description","instructions","envText","ownerUserId","taskId","createdAt","updatedAt") VALUES (3,'persist','','','',1,NULL,1,1),(4,'taskcred','','','',NULL,1,1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","pausedAgentIds","executorAgentId","credentialIds","referencedRepoIds","createdAt","updatedAt") VALUES (1,1,'T','D','open',true,'FREQ=DAILY',900000,1000000,'[1]'::jsonb,'[1]'::jsonb,'[2]'::jsonb,1,'[3,4]'::jsonb,'[1]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1);
    INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,1,0,555,true,1);
  `)
  await target.syncIdentities()
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 1, now, {
      type: 'user',
      id: null,
      taskId: null,
    }),
  )
  expect(nextId).toBeGreaterThan(1)
  expect(
    await target.one(
      'SELECT "status","isRecurring","nextRunAt"::float8 AS "nextRunAt","relatedIds" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({
    status: 'closed',
    isRecurring: false,
    nextRunAt: null,
    relatedIds: [nextId],
  })
  expect(
    await target.one(
      'SELECT "title","description","isRecurring","recurrenceRule","dtstart"::float8 AS "dtstart","nextRunAt"::float8 AS "nextRunAt","recurringAgentIds","agentIds","pausedAgentIds","executorAgentId","credentialIds","referencedRepoIds","relatedIds" FROM "tasks" WHERE "id"=$1',
      [nextId],
    ),
  ).toEqual({
    title: 'T',
    description: 'D',
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY',
    dtstart: 900000,
    nextRunAt: 1000000,
    recurringAgentIds: [1],
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    // 任务作用域凭证 4 不延续，只保留持久凭证 3
    credentialIds: [3],
    referencedRepoIds: [1],
    relatedIds: [1],
  })
  expect(
    await target.one('SELECT count(*)::int AS n FROM "sessions" WHERE "taskId"=$1', [nextId]),
  ).toEqual({ n: 0 })
  // 关闭实例自身取消置顶、保留关注。
  expect(
    await target.one(
      'SELECT "pinnedAt"::float8 AS "pinnedAt","watching" FROM "taskUserStates" WHERE "taskId"=1',
    ),
  ).toEqual({ pinnedAt: null, watching: true })
  // 新实例延续关闭前的 per-user 置顶/关注；读水位重置、@ 水位不延续。
  expect(
    await target.one(
      'SELECT "pinnedAt"::float8 AS "pinnedAt","watching","lastMentionEventId","lastReadEventId" FROM "taskUserStates" WHERE "taskId"=$1',
      [nextId],
    ),
  ).toEqual({ pinnedAt: 555, watching: true, lastMentionEventId: null, lastReadEventId: 0 })
  expect(
    await target.query(
      'SELECT "type","taskId" FROM "taskEvents" WHERE "taskId" = ANY($1::int[]) ORDER BY "id"',
      [[1, nextId]],
    ),
  ).toEqual([
    { type: 'task_closed', taskId: 1 },
    { type: 'task_created', taskId: nextId },
    { type: 'tasks_linked', taskId: 1 },
    { type: 'tasks_linked', taskId: nextId },
  ])

  // 手动关闭后的新实例第一次触发：从 relatedIds 找回上一实例并补提示。
  expect(
    await committedChanges.transaction(db.orm, (tx, changes) =>
      triggerRecurringOccurrence(tx, changes, nextId, now + 1, {
        type: 'user',
        id: null,
        taskId: null,
      }),
    ),
  ).toBe(nextId)
  expect(
    await target.one(
      `SELECT "content" FROM "taskEvents" WHERE "taskId"=$1 AND "type"='task_triggered'`,
      [nextId],
    ),
  ).toEqual({
    content:
      '提示：先检查[上一任务实例](mention://task/1)的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；',
  })
})

it('resets auto-follow-up activity from canonical activity Events and clears it on close', async () => {
  await task(true)
  await target.client.query('UPDATE "tasks" SET "autoFollowUpLastActivityAt"=7 WHERE "id"=1')
  const { recordTaskEvent } = await import('../../src/task-events.js')
  await committedChanges.transaction(db.orm, (tx, changes) =>
    recordTaskEvent(
      tx,
      {
        taskId: 1,
        type: 'comment',
        content: 'human activity',
        author: { type: 'user', id: null, taskId: null },
        at: now,
      },
      changes,
    ),
  )
  expect(
    await target.one(
      'SELECT "autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({ autoFollowUpLastActivityAt: now })
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 1, now + 1, { type: 'user', id: null, taskId: null }),
  )
  expect(
    await target.one(
      'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({ autoFollowUpEnabled: false, autoFollowUpLastActivityAt: null })
})

it('loads the compiled production Scheduler under native Node ESM', async () => {
  const { execFileSync } = await import('node:child_process')
  const { existsSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(new URL(import.meta.url).pathname), '../..')
  // CI 的 test 脚本会先 build；直接跑 vitest 时 dist 可能不存在。
  // 缺了就按仓库命令补建一次，避免把"还没构建"当成代码失败，也让这条断言始终真正执行。
  if (!existsSync(join(root, 'dist/scheduler.js')))
    execFileSync('bun', ['run', 'build'], { cwd: root, stdio: 'pipe' })
  execFileSync(process.execPath, ['-e', "import('./dist/scheduler.js')"], {
    cwd: root,
    stdio: 'pipe',
  })
})

it('permanently closes a recurring Task without chaining another instance', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","description","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","pausedAgentIds","credentialIds","referencedRepoIds","createdAt","updatedAt") VALUES (2,1,'Permanent','D','open',true,'FREQ=DAILY',900000,1000000,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,1,1);
    INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,2,0,888,true,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 2, now, { type: 'user', id: null, taskId: null }, true),
  )

  expect(nextId).toBeNull()
  expect(
    await target.one(
      'SELECT "status","isRecurring","nextRunAt"::float8 AS "nextRunAt" FROM "tasks" WHERE "id"=2',
    ),
  ).toEqual({ status: 'closed', isRecurring: false, nextRunAt: null })
  // 永久关闭不创建继任，置顶直接取消、关注保留。
  expect(
    await target.one(
      'SELECT "pinnedAt"::float8 AS "pinnedAt","watching" FROM "taskUserStates" WHERE "taskId"=2',
    ),
  ).toEqual({ pinnedAt: null, watching: true })
})

it('reopening a historical closed recurring Task makes it ordinary', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","nextRunAt","recurringAgentIds","createdAt","updatedAt") VALUES (2,1,'Historical recurring','closed',true,123,'[1]'::jsonb,1,1)`,
  )
  const { recordTaskEvent } = await import('../../src/task-events.js')
  await committedChanges.transaction(db.orm, (tx, changes) =>
    recordTaskEvent(
      tx,
      {
        taskId: 2,
        type: 'task_reopened',
        author: { type: 'user', id: null, taskId: null },
        at: now,
      },
      changes,
    ),
  )

  expect(
    await target.one(
      'SELECT "status","isRecurring","nextRunAt"::float8 AS "nextRunAt" FROM "tasks" WHERE "id"=2',
    ),
  ).toEqual({ status: 'open', isRecurring: false, nextRunAt: null })
})

it('closing an ordinary Task clears per-user pinned state', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","createdAt","updatedAt") VALUES (3,1,'Pinned','open',1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,3,0,777,true,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 3, now, {
      type: 'user',
      id: null,
      taskId: null,
    }),
  )

  expect(
    await target.one(
      'SELECT "pinnedAt"::float8 AS "pinnedAt","watching" FROM "taskUserStates" WHERE "taskId"=3',
    ),
  ).toEqual({ pinnedAt: null, watching: true })
})

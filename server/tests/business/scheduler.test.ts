import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { triggerRecurringTask } from '../../src/recurring-task.js'
import { Scheduler } from '../../src/scheduler.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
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
    { type: 'task_triggered', agentChanges: null },
    {
      type: 'agents_updated',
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
  await target.syncIdentities()
  await scheduler().tick()

  const tasks = await target.query(
    'SELECT "id","status","relatedIds","lastTriggeredAt"::float8 AS "lastTriggeredAt","nextRunAt"::float8 AS "nextRunAt","agentIds","executorAgentId","reviewerAgentId","workflowStage" FROM "tasks" ORDER BY "id"',
  )
  const nextId = Number((tasks[1] as { id: number } | undefined)?.id)
  expect(nextId).toBeGreaterThan(1)
  expect(tasks).toEqual([
    {
      id: 1,
      status: 'closed',
      relatedIds: [nextId],
      lastTriggeredAt: 950000,
      nextRunAt: 999999,
      agentIds: [1],
      executorAgentId: 1,
      reviewerAgentId: 1,
      workflowStage: 'discussing',
    },
    {
      id: nextId,
      status: 'open',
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
    { taskId: 1, type: 'task_closed' },
    { taskId: nextId, type: 'task_created' },
    { taskId: 1, type: 'tasks_linked' },
    { taskId: nextId, type: 'tasks_linked' },
    { taskId: nextId, type: 'task_triggered' },
    { taskId: nextId, type: 'agents_updated' },
  ])
  expect(wakes).toEqual([nextId])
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

it('does not overwrite an explicit non-discussing stage when a never-triggered recurring occurrence fires', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isRecurring","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","executorAgentId","reviewerAgentId","workflowStage","createdAt","updatedAt") VALUES (1,1,'T','open',true,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'[1]'::jsonb,'[1]'::jsonb,1,1,'reviewing',1,1)`,
  )
  await target.syncIdentities()
  await scheduler().tick()

  expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=1')).toEqual({
    workflowStage: 'reviewing',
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
        type: 'human',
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
        '[@Agent 1](mention://agent/1) 请回顾任务目标、最近进展和未完成事项，继续推进任务。先自己检查、检验：交付不合格、不完整、留下尾巴就是没完成，不要交给 Boss 明显有问题的结果；反思自己的交付，找事情做，把没做好的做好，不要干等，不要每次都回复没用的废话。决策、交付、代码要研究清楚、考虑充分再定，把依据讲明白——理由、研究证据、设计依据，从用户角度，以用户需求和体验为标准做判断；给推荐决策写到提案，提案要附设计原型、交互效果，让 Boss 能直接看清楚、看明白。若在等待外部结果，请立即检查并持续跟进；若是协调任务，请检查并推动相关任务。有新的进展或问题就评论汇报，不要只汇报现状后结束，有阻塞请处理或明确上报；若确认已无任何 Agent 可执行的事项、只剩 Boss 处理且交付已自查合格，直接说明「已完成并自查合格」，由 reviewer 核验后关闭自动跟进。',
    },
  ])
  expect(rows[0]?.content).toContain('由 reviewer 核验后关闭自动跟进')
  expect(rows[0]?.content.match(/mention:\/\/agent\//g)).toHaveLength(1)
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
})

it('escapes the executor name in the auto-follow-up Markdown link', async () => {
  await task(true)
  await target.client.query(`UPDATE "agents" SET "name"='Agent [A] \\ test' WHERE "id"=1`)
  await target.client.query('UPDATE "tasks" SET "autoFollowUpLastActivityAt"=$1 WHERE "id"=1', [
    now - 101,
  ])

  await scheduler().tick()

  expect(
    await target.one(`SELECT "content" FROM "taskEvents" WHERE "type"='auto_follow_up'`),
  ).toMatchObject({
    content: expect.stringContaining('[@Agent \\[A\\] \\\\ test](mention://agent/1)'),
  })
})

it('closing a recurring instance atomically creates and links an empty next instance', async () => {
  await target.client.query(`
    INSERT INTO "credentials" ("id","name","description","instructions","envText","ownerUserId","taskId","createdAt","updatedAt") VALUES (3,'persist','','','',1,NULL,1,1),(4,'taskcred','','','',NULL,1,1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","isRecurring","isPinned","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","pausedAgentIds","executorAgentId","credentialIds","referencedRepoIds","createdAt","updatedAt") VALUES (1,1,'T','D','open',true,true,'FREQ=DAILY',900000,1000000,'[1]'::jsonb,'[1]'::jsonb,'[2]'::jsonb,1,'[3,4]'::jsonb,'[1]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,'active',1,1);
    INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,1,0,555,true,1);
  `)
  await target.syncIdentities()
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 1, now, {
      type: 'human',
      id: null,
      taskId: null,
    }),
  )
  expect(nextId).toBeGreaterThan(1)
  expect(await target.one('SELECT "status","relatedIds" FROM "tasks" WHERE "id"=1')).toEqual({
    status: 'closed',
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
        author: { type: 'human', id: null, taskId: null },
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
    closeTaskAndChainRecurring(tx, changes, 1, now + 1, { type: 'human', id: null, taskId: null }),
  )
  expect(
    await target.one(
      'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
    ),
  ).toEqual({ autoFollowUpEnabled: false, autoFollowUpLastActivityAt: null })
})

it('loads the compiled production Scheduler under native Node ESM', async () => {
  const { execFileSync } = await import('node:child_process')
  const { dirname, join } = await import('node:path')
  const root = join(dirname(new URL(import.meta.url).pathname), '../..')
  execFileSync(process.execPath, ['-e', "import('./dist/scheduler.js')"], {
    cwd: root,
    stdio: 'pipe',
  })
})

it('permanently closes a recurring Task without chaining another instance', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","description","status","isRecurring","isPinned","recurrenceRule","dtstart","nextRunAt","recurringAgentIds","agentIds","pausedAgentIds","credentialIds","referencedRepoIds","createdAt","updatedAt") VALUES (2,1,'Permanent','D','open',true,true,'FREQ=DAILY',900000,1000000,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,1,1);
    INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,2,0,888,true,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(
      tx,
      changes,
      2,
      now,
      { type: 'human', id: null, taskId: null },
      true,
    ),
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

it('closing an ordinary Task clears per-user pinned state', async () => {
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","isPinned","createdAt","updatedAt") VALUES (3,1,'Pinned','open',true,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "taskUserStates" ("userId","taskId","lastReadEventId","pinnedAt","watching","updatedAt") VALUES (1,3,0,777,true,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  await committedChanges.transaction(db.orm, (tx, changes) =>
    closeTaskAndChainRecurring(tx, changes, 3, now, {
      type: 'human',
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

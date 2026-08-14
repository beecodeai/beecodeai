import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { Scheduler } from '../../src/scheduler.js'

let root: string, db: ServerDatabase, now: number, wakes: string[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scheduler-'))
  db = openDatabase(join(root, 'server.db'))
  now = 1_000_000
  wakes = []
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,createdAt,updatedAt) VALUES('c','C',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','c','claude',1,1),('b','c','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://github.com/x/y.git',1,1);
  `)
})
afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})
function scheduler() {
  return new Scheduler(db.sqlite, {
    now: () => now,
    wakeTask: (id) => wakes.push(id),
    autoFollowUpMs: 100,
    replyReminderMs: 100,
  })
}
function task(values: string) {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,status,agentIds,executorAgentId,createdAt,updatedAt,${values.split('=')[0]}) VALUES('t',1,'r','T','open','["a"]','a',1,1,${values.split('=').slice(1).join('=')})`,
  )
  db.sqlite.exec(
    "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,lastStatus,lastStatusAt,createdAt,updatedAt) VALUES('s','t','a','c','active','idle',1,1,1)",
  )
}

it('triggers a due recurring Task once, restores members, plans Session and advances durable cursor', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,status,isRecurring,recurrenceRule,dtstart,nextRunAt,recurringAgentIds,createdAt,updatedAt) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]',1,1)`,
  )
  const s = scheduler()
  await s.tick()
  await s.tick()
  expect(
    db.sqlite.prepare("SELECT COUNT(*) AS n FROM taskEvents WHERE type='task_triggered'").get(),
  ).toEqual({ n: 1 })
  expect(
    db.sqlite.prepare("SELECT agentIds,lastTriggeredAt,nextRunAt FROM tasks WHERE id='t'").get(),
  ).toEqual({ agentIds: '["a"]', lastTriggeredAt: now, nextRunAt: 1010000 })
  expect(db.sqlite.prepare("SELECT desiredState FROM sessions WHERE taskId='t'").get()).toEqual({
    desiredState: 'active',
  })
  expect(wakes).toEqual(['t'])
})

it('skips a busy recurring occurrence and advances without emitting an Event', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,status,isRecurring,recurrenceRule,dtstart,nextRunAt,recurringAgentIds,agentIds,createdAt,updatedAt) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]','["a"]',1,1); INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,lastStatus,lastStatusAt,createdAt,updatedAt) VALUES('s','t','a','c','active','turn_running',1,1,1)`,
  )
  await scheduler().tick()
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM taskEvents').get()).toEqual({ n: 0 })
  expect(db.sqlite.prepare("SELECT nextRunAt FROM tasks WHERE id='t'").get()).toEqual({
    nextRunAt: 1010000,
  })
})

it('emits one durable auto-follow-up after inactivity and survives repeated/restarted ticks', async () => {
  task('autoFollowUpEnabled=1')
  db.sqlite.prepare("UPDATE tasks SET autoFollowUpLastActivityAt=? WHERE id='t'").run(now - 101)
  await scheduler().tick()
  await scheduler().tick()
  now += 101
  await scheduler().tick()
  let rows = db.sqlite
    .prepare("SELECT payload FROM taskEvents WHERE type='comment'")
    .all() as Array<{ payload: string }>
  expect(rows).toHaveLength(1)
  expect(JSON.parse(rows[0]?.payload ?? '{}').kind).toBe('auto_follow_up')

  const { appendEvent } = await import('../../src/task-events.js')
  appendEvent(db.sqlite, {
    taskId: 't',
    type: 'agents_updated',
    payload: { changes: [] },
    author: { type: 'human', id: null, taskId: null },
    at: now,
  })
  now += 101
  await scheduler().tick()
  rows = db.sqlite.prepare("SELECT payload FROM taskEvents WHERE type='comment'").all() as Array<{
    payload: string
  }>
  expect(rows.map((row) => JSON.parse(row.payload).kind)).toEqual([
    'auto_follow_up',
    'auto_follow_up',
  ])
  expect(wakes).toEqual(['t', 't'])
})

it('emits one reply reminder per pending comment interval and a new one after an agent reply', async () => {
  task('autoFollowUpEnabled=0')
  db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now - 101, JSON.stringify({ content: 'please reply' }))
  await scheduler().tick()
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM taskEvents WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .get(),
  ).toEqual({ n: 1 })
  now += 1000
  db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES('t','comment','a','agent','t',?,?)",
    )
    .run(now, JSON.stringify({ content: 'done' }))
  db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now + 1, JSON.stringify({ content: 'one more' }))
  now += 102
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM taskEvents WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .get(),
  ).toEqual({ n: 2 })
})

it('closing a recurring instance atomically creates and links an empty next instance', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,description,status,isRecurring,recurrenceRule,dtstart,nextRunAt,recurringAgentIds,agentIds,pausedAgentIds,executorAgentId,credentialIds,referencedRepoIds,createdAt,updatedAt) VALUES('t',1,'r','T','D','open',1,'FREQ=DAILY',900000,1000000,'["a"]','["a"]','["b"]','a','["cred"]','["r"]',1,1); INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('s','t','a','c','active',1,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = closeTaskAndChainRecurring(db.sqlite, 't', now, {
    type: 'human',
    id: null,
    taskId: null,
  })
  expect(nextId).toMatch(/^task_/)
  expect(db.sqlite.prepare("SELECT status,relatedIds FROM tasks WHERE id='t'").get()).toEqual({
    status: 'closed',
    relatedIds: JSON.stringify([nextId]),
  })
  expect(
    db.sqlite
      .prepare(
        'SELECT title,description,isRecurring,recurrenceRule,dtstart,nextRunAt,recurringAgentIds,agentIds,pausedAgentIds,executorAgentId,credentialIds,referencedRepoIds,relatedIds FROM tasks WHERE id=?',
      )
      .get(nextId),
  ).toEqual({
    title: 'T',
    description: 'D',
    isRecurring: 1,
    recurrenceRule: 'FREQ=DAILY',
    dtstart: 900000,
    nextRunAt: 1000000,
    recurringAgentIds: '["a"]',
    agentIds: '[]',
    pausedAgentIds: '[]',
    executorAgentId: null,
    credentialIds: '[]',
    referencedRepoIds: '[]',
    relatedIds: '["t"]',
  })
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE taskId=?').get(nextId),
  ).toEqual({ n: 0 })
  expect(
    db.sqlite
      .prepare("SELECT type,taskId FROM taskEvents WHERE taskId IN ('t',?) ORDER BY id")
      .all(nextId),
  ).toEqual([
    { type: 'task_closed', taskId: 't' },
    { type: 'task_created', taskId: nextId },
    { type: 'tasks_linked', taskId: 't' },
    { type: 'tasks_linked', taskId: nextId },
  ])
})

it('resets auto-follow-up activity from canonical activity Events and clears it on close', async () => {
  task('autoFollowUpEnabled=1')
  db.sqlite.prepare("UPDATE tasks SET autoFollowUpLastActivityAt=? WHERE id='t'").run(7)
  const { appendEvent } = await import('../../src/task-events.js')
  appendEvent(db.sqlite, {
    taskId: 't',
    type: 'comment',
    payload: { content: 'human activity' },
    author: { type: 'human', id: null, taskId: null },
    at: now,
  })
  expect(
    db.sqlite.prepare("SELECT autoFollowUpLastActivityAt FROM tasks WHERE id='t'").get(),
  ).toEqual({ autoFollowUpLastActivityAt: now })
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  closeTaskAndChainRecurring(db.sqlite, 't', now + 1, {
    type: 'human',
    id: null,
    taskId: null,
  })
  expect(
    db.sqlite.prepare("SELECT autoFollowUpLastActivityAt FROM tasks WHERE id='t'").get(),
  ).toEqual({ autoFollowUpLastActivityAt: null })
})

it('isolates malformed reply-reminder candidates and continues evaluating healthy Tasks', async () => {
  task('autoFollowUpEnabled=0')
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,status,agentIds,executorAgentId,createdAt,updatedAt) VALUES('bad',2,'r','Bad','open','["a"]','a',1,1);
     INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,lastStatus,lastStatusAt,createdAt,updatedAt) VALUES('bad-s','bad','a','c','active','idle',1,1,1);`,
  )
  db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('bad','comment','human',?,'null')",
    )
    .run(now - 101)
  db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now - 101, JSON.stringify({ content: 'healthy pending comment' }))
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT taskId FROM taskEvents WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .all(),
  ).toEqual([{ taskId: 't' }])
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
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repoId,title,description,status,isRecurring,recurrenceRule,dtstart,nextRunAt,recurringAgentIds,agentIds,pausedAgentIds,credentialIds,referencedRepoIds,createdAt,updatedAt) VALUES('permanent',2,'r','Permanent','D','open',1,'FREQ=DAILY',900000,1000000,'[]','[]','[]','[]','[]',1,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = closeTaskAndChainRecurring(
    db.sqlite,
    'permanent',
    now,
    { type: 'human', id: null, taskId: null },
    true,
  )

  expect(nextId).toBeNull()
  expect(
    db.sqlite
      .prepare('SELECT status,isRecurring,nextRunAt FROM tasks WHERE id=?')
      .get('permanent'),
  ).toEqual({ status: 'closed', isRecurring: 0, nextRunAt: null })
})

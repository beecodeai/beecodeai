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
    INSERT INTO computers(id,display_name,created_at,updated_at) VALUES('c','C',1,1);
    INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a','c','claude',1,1),('b','c','claude',1,1);
    INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r','git','https://github.com/x/y.git',1,1);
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
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,executor_agent_id,created_at,updated_at,${values.split('=')[0]}) VALUES('t',1,'r','T','open','["a"]','a',1,1,${values.split('=').slice(1).join('=')})`,
  )
  db.sqlite.exec(
    "INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('s','t','a','c','active','idle',1,1,1)",
  )
}

it('triggers a due recurring Task once, restores members, plans Session and advances durable cursor', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repo_id,title,status,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,created_at,updated_at) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]',1,1)`,
  )
  const s = scheduler()
  await s.tick()
  await s.tick()
  expect(
    db.sqlite.prepare("SELECT COUNT(*) AS n FROM task_events WHERE type='task_triggered'").get(),
  ).toEqual({ n: 1 })
  expect(
    db.sqlite
      .prepare("SELECT agent_ids,last_triggered_at,next_run_at FROM tasks WHERE id='t'")
      .get(),
  ).toEqual({ agent_ids: '["a"]', last_triggered_at: now, next_run_at: 1010000 })
  expect(db.sqlite.prepare("SELECT desired_state FROM sessions WHERE task_id='t'").get()).toEqual({
    desired_state: 'active',
  })
  expect(wakes).toEqual(['t'])
})

it('skips a busy recurring occurrence and advances without emitting an Event', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repo_id,title,status,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,agent_ids,created_at,updated_at) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]','["a"]',1,1); INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('s','t','a','c','active','turn_running',1,1,1)`,
  )
  await scheduler().tick()
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_events').get()).toEqual({ n: 0 })
  expect(db.sqlite.prepare("SELECT next_run_at FROM tasks WHERE id='t'").get()).toEqual({
    next_run_at: 1010000,
  })
})

it('emits one durable auto-follow-up after inactivity and survives repeated/restarted ticks', async () => {
  task('auto_follow_up_enabled=1')
  db.sqlite
    .prepare("UPDATE tasks SET auto_follow_up_last_activity_at=? WHERE id='t'")
    .run(now - 101)
  await scheduler().tick()
  await scheduler().tick()
  await scheduler().tick()
  const rows = db.sqlite
    .prepare("SELECT payload FROM task_events WHERE type='comment'")
    .all() as Array<{ payload: string }>
  expect(rows).toHaveLength(1)
  expect(JSON.parse(rows[0]?.payload ?? '{}').kind).toBe('auto_follow_up')
  expect(wakes).toEqual(['t'])
})

it('emits one reply reminder per pending comment interval and a new one after an agent reply', async () => {
  task('auto_follow_up_enabled=0')
  db.sqlite
    .prepare(
      "INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now - 101, JSON.stringify({ content: 'please reply' }))
  await scheduler().tick()
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .get(),
  ).toEqual({ n: 1 })
  now += 1000
  db.sqlite
    .prepare(
      "INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES('t','comment','a','agent','t',?,?)",
    )
    .run(now, JSON.stringify({ content: 'done' }))
  db.sqlite
    .prepare(
      "INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now + 1, JSON.stringify({ content: 'one more' }))
  now += 102
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM task_events WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .get(),
  ).toEqual({ n: 2 })
})

it('closing a recurring instance atomically creates and links an empty next instance', async () => {
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repo_id,title,description,status,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,agent_ids,paused_agent_ids,executor_agent_id,credential_ids,referenced_repo_ids,created_at,updated_at) VALUES('t',1,'r','T','D','open',1,'FREQ=DAILY',900000,1000000,'["a"]','["a"]','["b"]','a','["cred"]','["r"]',1,1); INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,created_at,updated_at) VALUES('s','t','a','c','active',1,1)`,
  )
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  const nextId = closeTaskAndChainRecurring(db.sqlite, 't', now, {
    type: 'human',
    id: null,
    taskId: null,
  })
  expect(nextId).toMatch(/^task_/)
  expect(db.sqlite.prepare("SELECT status,related_ids FROM tasks WHERE id='t'").get()).toEqual({
    status: 'closed',
    related_ids: JSON.stringify([nextId]),
  })
  expect(
    db.sqlite
      .prepare(
        'SELECT title,description,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,agent_ids,paused_agent_ids,executor_agent_id,credential_ids,referenced_repo_ids,related_ids FROM tasks WHERE id=?',
      )
      .get(nextId),
  ).toEqual({
    title: 'T',
    description: 'D',
    is_recurring: 1,
    recurrence_rule: 'FREQ=DAILY',
    dtstart: 900000,
    next_run_at: 1000000,
    recurring_agent_ids: '["a"]',
    agent_ids: '[]',
    paused_agent_ids: '[]',
    executor_agent_id: null,
    credential_ids: '[]',
    referenced_repo_ids: '[]',
    related_ids: '["t"]',
  })
  expect(
    db.sqlite.prepare('SELECT COUNT(*) AS n FROM sessions WHERE task_id=?').get(nextId),
  ).toEqual({ n: 0 })
  expect(
    db.sqlite
      .prepare("SELECT type,task_id FROM task_events WHERE task_id IN ('t',?) ORDER BY id")
      .all(nextId),
  ).toEqual([
    { type: 'task_closed', task_id: 't' },
    { type: 'task_created', task_id: nextId },
    { type: 'tasks_linked', task_id: 't' },
    { type: 'tasks_linked', task_id: nextId },
  ])
})

it('resets auto-follow-up activity from canonical activity Events and clears it on close', async () => {
  task('auto_follow_up_enabled=1')
  db.sqlite.prepare("UPDATE tasks SET auto_follow_up_last_activity_at=? WHERE id='t'").run(7)
  const { appendEvent } = await import('../../src/task-events.js')
  appendEvent(db.sqlite, {
    taskId: 't',
    type: 'comment',
    payload: { content: 'human activity' },
    author: { type: 'human', id: null, taskId: null },
    at: now,
  })
  expect(
    db.sqlite.prepare("SELECT auto_follow_up_last_activity_at FROM tasks WHERE id='t'").get(),
  ).toEqual({ auto_follow_up_last_activity_at: now })
  const { closeTaskAndChainRecurring } = await import('../../src/recurring-task.js')
  closeTaskAndChainRecurring(db.sqlite, 't', now + 1, {
    type: 'human',
    id: null,
    taskId: null,
  })
  expect(
    db.sqlite.prepare("SELECT auto_follow_up_last_activity_at FROM tasks WHERE id='t'").get(),
  ).toEqual({ auto_follow_up_last_activity_at: null })
})

it('isolates malformed reply-reminder candidates and continues evaluating healthy Tasks', async () => {
  task('auto_follow_up_enabled=0')
  db.sqlite.exec(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,executor_agent_id,created_at,updated_at) VALUES('bad',2,'r','Bad','open','["a"]','a',1,1);
     INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('bad-s','bad','a','c','active','idle',1,1,1);`,
  )
  db.sqlite
    .prepare(
      "INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('bad','comment','human',?,'null')",
    )
    .run(now - 101)
  db.sqlite
    .prepare(
      "INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('t','comment','human',?,?)",
    )
    .run(now - 101, JSON.stringify({ content: 'healthy pending comment' }))
  await scheduler().tick()
  expect(
    db.sqlite
      .prepare(
        "SELECT task_id FROM task_events WHERE json_extract(payload,'$.kind')='reply_reminder'",
      )
      .all(),
  ).toEqual([{ task_id: 't' }])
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

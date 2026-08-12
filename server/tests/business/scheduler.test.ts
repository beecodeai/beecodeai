import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { Scheduler } from '../../src/scheduler.js'

let root: string, db: ServerDatabase, now: number, wakes: string[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scheduler-')); db = openDatabase(join(root, 'server.db')); now = 1_000_000; wakes = []
  db.sqlite.exec(`
    INSERT INTO computers(id,display_name,created_at,updated_at) VALUES('c','C',1,1);
    INSERT INTO agents(id,computer_id,runtime_type,created_at,updated_at) VALUES('a','c','claude',1,1),('b','c','claude',1,1);
    INSERT INTO repos(id,repo_type,git_url,created_at,updated_at) VALUES('r','git','https://github.com/x/y.git',1,1);
  `)
})
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
function scheduler() { return new Scheduler(db.sqlite, { now: () => now, wakeTask: (id) => wakes.push(id), autoFollowUpMs: 100, replyReminderMs: 100 }) }
function task(values: string) { db.sqlite.exec(`INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,executor_agent_id,created_at,updated_at,${values.split('=')[0]}) VALUES('t',1,'r','T','open','["a"]','a',1,1,${values.split('=').slice(1).join('=')})`); db.sqlite.exec("INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('s','t','a','c','active','idle',1,1,1)") }

it('triggers a due recurring Task once, restores members, plans Session and advances durable cursor', async () => {
  db.sqlite.exec(`INSERT INTO tasks(id,num,repo_id,title,status,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,created_at,updated_at) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]',1,1)`)
  const s = scheduler(); await s.tick(); await s.tick()
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM task_events WHERE type='task_triggered'").get()).toEqual({ n: 1 })
  expect(db.sqlite.prepare("SELECT agent_ids,last_triggered_at,next_run_at FROM tasks WHERE id='t'").get()).toEqual({ agent_ids: '["a"]', last_triggered_at: now, next_run_at: 1010000 })
  expect(db.sqlite.prepare("SELECT desired_state FROM sessions WHERE task_id='t'").get()).toEqual({ desired_state: 'active' })
  expect(wakes).toEqual(['t'])
})

it('skips a busy recurring occurrence and advances without emitting an Event', async () => {
  db.sqlite.exec(`INSERT INTO tasks(id,num,repo_id,title,status,is_recurring,recurrence_rule,dtstart,next_run_at,recurring_agent_ids,agent_ids,created_at,updated_at) VALUES('t',1,'r','T','open',1,'FREQ=SECONDLY;INTERVAL=10',900000,999999,'["a"]','["a"]',1,1); INSERT INTO sessions(id,task_id,agent_id,computer_id,desired_state,last_status,last_status_at,created_at,updated_at) VALUES('s','t','a','c','active','turn_running',1,1,1)`)
  await scheduler().tick()
  expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM task_events').get()).toEqual({ n: 0 })
  expect(db.sqlite.prepare("SELECT next_run_at FROM tasks WHERE id='t'").get()).toEqual({ next_run_at: 1010000 })
})

it('emits one durable auto-follow-up after inactivity and survives repeated/restarted ticks', async () => {
  task('auto_follow_up_enabled=1'); db.sqlite.prepare("UPDATE tasks SET auto_follow_up_last_activity_at=? WHERE id='t'").run(now - 101)
  await scheduler().tick(); await scheduler().tick(); await scheduler().tick()
  const rows = db.sqlite.prepare("SELECT payload FROM task_events WHERE type='comment'").all() as Array<{ payload: string }>
  expect(rows).toHaveLength(1); expect(JSON.parse(rows[0]!.payload).kind).toBe('auto_follow_up'); expect(wakes).toEqual(['t'])
})

it('emits one reply reminder per pending comment interval and a new one after an agent reply', async () => {
  task('auto_follow_up_enabled=0')
  db.sqlite.prepare("INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('t','comment','human',?,?)").run(now - 101, JSON.stringify({ content: 'please reply' }))
  await scheduler().tick(); await scheduler().tick()
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM task_events WHERE json_extract(payload,'$.kind')='reply_reminder'").get()).toEqual({ n: 1 })
  now += 1000
  db.sqlite.prepare("INSERT INTO task_events(task_id,type,author_id,author_type,author_task_id,created_at,payload) VALUES('t','comment','a','agent','t',?,?)").run(now, JSON.stringify({ content: 'done' }))
  db.sqlite.prepare("INSERT INTO task_events(task_id,type,author_type,created_at,payload) VALUES('t','comment','human',?,?)").run(now + 1, JSON.stringify({ content: 'one more' }))
  now += 102
  await scheduler().tick()
  expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM task_events WHERE json_extract(payload,'$.kind')='reply_reminder'").get()).toEqual({ n: 2 })
})

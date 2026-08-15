import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import {
  applyAgentChanges,
  planAgentChanges,
  type TaskAgentSnapshot,
} from '../../src/task-agent-changes.js'
import { recordTaskEvent, taskEventRow } from '../../src/task-events.js'

const roots: string[] = []
const databases: ServerDatabase[] = []
afterEach(() => {
  for (const database of databases.splice(0)) database.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function database() {
  const root = mkdtempSync(join(tmpdir(), 'task-event-model-'))
  roots.push(root)
  const result = openDatabase(join(root, 'server.db'))
  databases.push(result)
  result.sqlite.exec(`
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://example.test/r.git',1,1);
    INSERT INTO tasks(id,num,repoId,title,status,createdAt,updatedAt) VALUES('t',1,'r','Task','open',1,1);
  `)
  return result.sqlite
}

const empty: TaskAgentSnapshot = {
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
}

describe('canonical applied agent changes', () => {
  it('materializes automatic roles in stable order and replays to the planned snapshot', () => {
    const planned = planAgentChanges(empty, [
      { action: 'assign_agent', agentId: 'a' },
      { action: 'assign_agent', agentId: 'b' },
    ])
    expect(planned.changes).toEqual([
      { action: 'assign_agent', agentId: 'a' },
      { action: 'assign_agent', agentId: 'b' },
      { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a' },
      { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'b' },
    ])
    expect(applyAgentChanges(empty, planned.changes)).toEqual(planned.task)
  })

  it('records pause, resume, removal, and required role handoff as applied facts', () => {
    const before: TaskAgentSnapshot = {
      agentIds: ['a', 'b'],
      pausedAgentIds: [],
      executorAgentId: 'a',
      reviewerAgentId: 'b',
    }
    const paused = planAgentChanges(before, [{ action: 'pause_agent', agentId: 'b' }])
    expect(paused.changes).toEqual([
      { action: 'pause_agent', agentId: 'b', fromStatus: 'active', toStatus: 'paused' },
    ])
    const resumed = planAgentChanges(paused.task, [{ action: 'resume_agent', agentId: 'b' }])
    expect(resumed.changes).toEqual([
      { action: 'resume_agent', agentId: 'b', fromStatus: 'paused', toStatus: 'active' },
    ])
    const removed = planAgentChanges(resumed.task, [
      { action: 'assign_role', role: 'executor', toAgentId: 'b' },
      { action: 'remove_agent', agentId: 'a' },
    ])
    expect(removed.changes).toEqual([
      { action: 'assign_role', role: 'executor', fromAgentId: 'a', toAgentId: 'b' },
      { action: 'remove_agent', agentId: 'a', fromStatus: 'active' },
    ])
    expect(applyAgentChanges(resumed.task, removed.changes)).toEqual(removed.task)
    expect(() =>
      planAgentChanges(resumed.task, [{ action: 'remove_agent', agentId: 'a' }]),
    ).toThrow(/RoleHandoffRequired/)
  })

  it('drops no-op retries without producing an empty business event', () => {
    const before: TaskAgentSnapshot = {
      agentIds: ['a'],
      pausedAgentIds: [],
      executorAgentId: 'a',
      reviewerAgentId: 'a',
    }
    expect(planAgentChanges(before, [{ action: 'assign_agent', agentId: 'a' }])).toEqual({
      changes: [],
      task: before,
    })
  })
})

describe('transactional event projection', () => {
  it('rolls back the inserted Event when the Task projection fails', () => {
    const db = database()
    db.exec(
      `CREATE TRIGGER fail_task_projection BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT,'projection failed'); END;`,
    )
    expect(() =>
      db.transaction(() =>
        recordTaskEvent(db, {
          taskId: 't',
          type: 'comment',
          author: { type: 'human', id: null, taskId: null },
          content: 'hello',
          at: 10,
        }),
      )(),
    ).toThrow(/projection failed/)
    expect(db.prepare('SELECT COUNT(*) AS n FROM taskEvents').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT lastEventId,updatedAt FROM tasks WHERE id='t'").get()).toEqual({
      lastEventId: null,
      updatedAt: 1,
    })
  })

  it('rolls back the initial Task row when task_created insertion fails', () => {
    const db = database()
    db.exec(
      `CREATE TRIGGER fail_task_event BEFORE INSERT ON taskEvents BEGIN SELECT RAISE(ABORT,'event failed'); END;`,
    )
    expect(() =>
      db.transaction(() => {
        db.prepare(
          "INSERT INTO tasks(id,num,repoId,title,status,createdAt,updatedAt) VALUES('new',2,'r','New','open',2,2)",
        ).run()
        recordTaskEvent(db, {
          taskId: 'new',
          type: 'task_created',
          author: { type: 'human', id: null, taskId: null },
          at: 2,
        })
      })(),
    ).toThrow(/event failed/)
    expect(db.prepare("SELECT 1 FROM tasks WHERE id='new'").get()).toBeUndefined()
  })

  it('rejects unknown event and author values instead of falling back', () => {
    expect(() => taskEventRow({ type: 'stage_changed' })).toThrow(/Unknown task event type/)
    expect(() => taskEventRow({ type: 'comment', authorType: 'unknown' })).toThrow(
      /Unknown task event author type/,
    )
    expect(() =>
      taskEventRow({
        type: 'comment',
        authorType: 'agent',
        authorId: null,
        authorTaskId: null,
      }),
    ).toThrow(/Invalid agent event author/)
    expect(() =>
      taskEventRow({
        type: 'comment',
        authorType: 'human',
        authorId: 'spoofed',
        authorTaskId: null,
      }),
    ).toThrow(/Invalid human event author/)
  })
})

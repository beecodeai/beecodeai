import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyAgentChanges,
  planAgentChanges,
  type TaskAgentSnapshot,
} from '../../src/task-agent-changes.js'
import { recordTaskEvent, taskEventRow } from '../../src/task-events.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []
afterEach(async () => {
  for (const database of databases.splice(0)) await database.cleanup()
})
async function database() {
  const result = await openTestDatabase('task_event_model')
  databases.push(result)
  await result.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://example.test/r.git',1,1)`,
  )
  await result.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","status","createdAt","updatedAt") VALUES (1,1,'Task','open',1,1)`,
  )
  return result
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

  it('keeps the other role holder when the second member receives an explicit role', () => {
    const before: TaskAgentSnapshot = {
      agentIds: ['a'],
      pausedAgentIds: [],
      executorAgentId: 'a',
      reviewerAgentId: 'a',
    }
    const planned = planAgentChanges(before, [
      { action: 'assign_agent', agentId: 'b' },
      { action: 'assign_role', role: 'executor', toAgentId: 'b' },
    ])

    expect(planned.task).toEqual({
      agentIds: ['a', 'b'],
      pausedAgentIds: [],
      executorAgentId: 'b',
      reviewerAgentId: 'a',
    })
    expect(applyAgentChanges(before, planned.changes)).toEqual(planned.task)
  })

  it('fills an unspecified empty-task role from a different mentioned member', () => {
    const planned = planAgentChanges(empty, [
      { action: 'assign_agent', agentId: 'a' },
      { action: 'assign_agent', agentId: 'b' },
      { action: 'assign_role', role: 'executor', toAgentId: 'b' },
    ])

    expect(planned.task).toEqual({
      agentIds: ['a', 'b'],
      pausedAgentIds: [],
      executorAgentId: 'b',
      reviewerAgentId: 'a',
    })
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
    ).toThrow(/移除职责成员/)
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

  it('normalizes assigning a paused member to resume and rejects nonmember pause/resume', () => {
    const paused: TaskAgentSnapshot = {
      agentIds: [],
      pausedAgentIds: ['a'],
      executorAgentId: 'a',
      reviewerAgentId: 'a',
    }
    expect(planAgentChanges(paused, [{ action: 'assign_agent', agentId: 'a' }]).changes).toEqual([
      { action: 'resume_agent', agentId: 'a', fromStatus: 'paused', toStatus: 'active' },
    ])
    expect(() => planAgentChanges(empty, [{ action: 'pause_agent', agentId: 'a' }])).toThrow(
      /不是当前成员/,
    )
    expect(() => planAgentChanges(empty, [{ action: 'resume_agent', agentId: 'a' }])).toThrow(
      /不是当前成员/,
    )
  })
})

describe('transactional event projection', () => {
  it('rolls back the inserted Event when the Task projection fails', async () => {
    const target = await database()
    await target.client.query(
      'ALTER TABLE "tasks" ADD CONSTRAINT test_reject_projection CHECK ("lastEventId" IS NULL) NOT VALID',
    )
    await expect(
      target.database.orm.transaction((tx) =>
        recordTaskEvent(tx, {
          taskId: 1,
          type: 'comment',
          author: { type: 'human', id: null, taskId: null },
          content: 'hello',
          at: 10,
        }),
      ),
    ).rejects.toThrow()
    expect(await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "taskEvents"')).toEqual({
      n: 0,
    })
    expect(
      await target.one(
        'SELECT "lastEventId","updatedAt"::float8 AS "updatedAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ lastEventId: null, updatedAt: 1 })
  })

  it('rolls back the initial Task row when task_created insertion fails', async () => {
    const target = await database()
    await target.client.query(
      `ALTER TABLE "taskEvents" ADD CONSTRAINT test_reject_created CHECK ("type" <> 'task_created') NOT VALID`,
    )
    await expect(
      target.database.orm.transaction(async (tx) => {
        await tx.execute(
          sql`INSERT INTO "tasks" ("id","repoId","title","status","createdAt","updatedAt") VALUES (2,1,'New','open',2,2)`,
        )
        await recordTaskEvent(tx, {
          taskId: 2,
          type: 'task_created',
          author: { type: 'human', id: null, taskId: null },
          at: 2,
        })
      }),
    ).rejects.toThrow()
    expect(await target.one('SELECT 1 FROM "tasks" WHERE "id"=2')).toBeUndefined()
  })

  it('rejects unknown event and author values instead of falling back', () => {
    expect(() => taskEventRow({ type: 'future_event' })).toThrow(/Unknown task event type/)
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

  it('records a reaction bound to its target without search indexing or follow-up activity', async () => {
    const target = await database()
    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5 WHERE "id"=1`,
    )
    const eventId = await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'reaction',
        author: { type: 'agent', id: 7, taskId: 1 },
        content: '👍',
        reactionToEventId: 555,
        at: 20,
      }),
    )

    const row = await target.one<Record<string, unknown>>(
      'SELECT * FROM "taskEvents" WHERE "id"=$1',
      [eventId],
    )
    expect(taskEventRow(row as Record<string, unknown>)).toMatchObject({
      id: eventId,
      type: 'reaction',
      content: '👍',
      reactionToEventId: 555,
      authorType: 'agent',
      authorId: 7,
      authorTaskId: 1,
    })
    expect(
      await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "searchOutbox"'),
    ).toEqual({ n: 0 })
    expect(
      await target.one<{ v: number }>(
        'SELECT "autoFollowUpLastActivityAt"::float8 AS v FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ v: 5 })
  })

  it('closes auto follow-up when the workflow reaches done or the task closes', async () => {
    const target = await database()
    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5, "workflowStage"='acceptance' WHERE "id"=1`,
    )

    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'workflow_action',
        workflowAction: 'accept',
        oldStage: 'acceptance',
        newStage: 'done',
        content: '验收通过',
        author: { type: 'human', id: null, taskId: null },
        at: 20,
      }),
    )
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: false, autoFollowUpLastActivityAt: null })

    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5 WHERE "id"=1`,
    )
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'task_closed',
        author: { type: 'human', id: null, taskId: null },
        at: 21,
      }),
    )
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: false, autoFollowUpLastActivityAt: null })
  })
})

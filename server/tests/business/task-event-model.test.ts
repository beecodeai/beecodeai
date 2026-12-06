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
    ).toThrow(/移除执行者或审查者/)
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
          author: { type: 'user', id: null, taskId: null },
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
          author: { type: 'user', id: null, taskId: null },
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
        authorType: 'user',
        authorId: 'spoofed',
        authorTaskId: null,
      }),
    ).toThrow(/Invalid user event author/)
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
        author: { type: 'user', id: null, taskId: null },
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
        author: { type: 'user', id: null, taskId: null },
        at: 21,
      }),
    )
    expect(
      await target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      ),
    ).toEqual({ autoFollowUpEnabled: false, autoFollowUpLastActivityAt: null })
  })

  it('keeps the pause across executor comments and resumes on human activity', async () => {
    const target = await database()
    const snapshot = () =>
      target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      )
    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5, "executorAgentId"=7 WHERE "id"=1`,
    )

    // 审查者接受提案：任务停在讨论阶段等负责人批准实施，自动跟进暂停但保留开启。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'accept',
        oldStage: 'discussing',
        newStage: 'discussing',
        content: '通过',
        author: { type: 'agent', id: 7, taskId: 1 },
        awaitsOwnerConfirm: true,
        at: 20,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 执行者自己的评论不解除暂停：任务仍停在等负责人处理。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        content: '还在等负责人批准',
        author: { type: 'agent', id: 7, taskId: 1 },
        at: 22,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 人类（不限于负责人）评论：任务恢复推进，自动跟进随新活动恢复。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        content: '成员补充',
        author: { type: 'user', id: 9, taskId: null },
        at: 30,
      }),
    )
    expect(await snapshot()).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 30 })
  })

  it('resumes the pause on a parent executor comment even when it is the same Agent', async () => {
    const target = await database()
    const snapshot = () =>
      target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      )
    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5, "executorAgentId"=7 WHERE "id"=1`,
    )

    // 子任务提案被接受 → 暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'accept',
        oldStage: 'discussing',
        newStage: 'discussing',
        content: '通过',
        author: { type: 'agent', id: 8, taskId: 2 },
        awaitsOwnerConfirm: true,
        at: 20,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 父 executor 与子 executor 是同一个 Agent（id=7），但作者分身属于父任务（taskId=9）：
    // 父 executor 的普通评论不改阶段，也要让子任务恢复自动跟进。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        content: '父任务补充',
        author: { type: 'agent', id: 7, taskId: 9 },
        at: 22,
      }),
    )
    expect(await snapshot()).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 22 })
  })

  it('keeps the pause across task agent comments, accepts and stage-preserving rejects', async () => {
    const target = await database()
    const snapshot = () =>
      target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      )
    await target.client.query(
      `UPDATE "tasks" SET "workflowStage"='acceptance', "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=5, "executorAgentId"=7, "reviewerAgentId"=8 WHERE "id"=1`,
    )

    // 验收被接受：任务停在验收阶段等负责人确认，自动跟进暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'accept',
        oldStage: 'acceptance',
        newStage: 'acceptance',
        content: '通过',
        author: { type: 'agent', id: 8, taskId: 1 },
        awaitsOwnerConfirm: true,
        at: 20,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 审查者（本任务 Agent）评论：不解除暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        content: '核过，状态无变化',
        author: { type: 'agent', id: 8, taskId: 1 },
        at: 22,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 审查者用长正文 accept 一条呈报：审查通过不带来新工作，不解除暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'accept',
        oldStage: 'acceptance',
        newStage: 'acceptance',
        content: '无变化，accept',
        author: { type: 'agent', id: 8, taskId: 1 },
        at: 24,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 审查者退回一条汇报（阶段不变）：本任务 Agent 的审查动作，不解除暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'reject',
        oldStage: 'acceptance',
        newStage: 'acceptance',
        content: '这条汇报不准确',
        author: { type: 'agent', id: 8, taskId: 1 },
        at: 26,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })

    // 退回验收卡（验收 → 实施）改了阶段：恢复。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'comment',
        workflowAction: 'reject',
        oldStage: 'acceptance',
        newStage: 'developing',
        content: '验收卡退回',
        author: { type: 'agent', id: 8, taskId: 1 },
        at: 28,
      }),
    )
    expect(await snapshot()).toEqual({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 28 })
  })

  it('pauses on a reaction accept in the acceptance stage even when the executor has open children', async () => {
    const target = await database()
    const snapshot = () =>
      target.one(
        'SELECT "autoFollowUpEnabled","autoFollowUpLastActivityAt"::float8 AS "autoFollowUpLastActivityAt" FROM "tasks" WHERE "id"=1',
      )
    // 父任务与子任务互不影响：即使还有 open 的子任务，验收被接受也一律暂停。
    await target.client.query(
      `INSERT INTO "tasks" ("id","repoId","teamId","title","status","parentTaskId","createdAt","updatedAt") VALUES (91,1,1,'子任务','open',1,1,1)`,
    )
    await target.client.query(
      `UPDATE "tasks" SET "autoFollowUpEnabled"=true, "autoFollowUpLastActivityAt"=30, "executorAgentId"=7, "workflowStage"='acceptance' WHERE "id"=1`,
    )

    // 短正文 accept 是 reaction，作者又是执行者本人，仍要按 awaitsOwnerConfirm 暂停。
    await target.database.orm.transaction((tx) =>
      recordTaskEvent(tx, {
        taskId: 1,
        type: 'reaction',
        workflowAction: 'accept',
        oldStage: 'developing',
        newStage: 'acceptance',
        content: '👍',
        reactionToEventId: 555,
        author: { type: 'agent', id: 7, taskId: 1 },
        awaitsOwnerConfirm: true,
        at: 20,
      }),
    )
    expect(await snapshot()).toEqual({
      autoFollowUpEnabled: true,
      autoFollowUpLastActivityAt: null,
    })
  })
})

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { serverRoot } from './environment.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = (prefix) => `${prefix}-${process.pid}-${Date.now().toString(36)}`

function openDb(env) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  return new Database(join(env.root, 'server.db'))
}

async function waitFor(label, operation, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { return await operation() } catch (error) { last = error }
    await delay(25)
  }
  throw new Error(`${label} timed out: ${last instanceof Error ? last.message : last}`)
}

function eventRows(env, taskId) {
  const db = openDb(env)
  try {
    return db.prepare('SELECT id,type,authorType,createdAt,payload FROM taskEvents WHERE taskId=? ORDER BY id').all(taskId)
      .map((row) => ({ ...row, payload: JSON.parse(row.payload) }))
  } finally { db.close() }
}

export function commentEventId(comment) {
  assert(Number.isInteger(comment?.id))
  return comment.id
}

export async function scenario5(env) {
  const { rpc } = env
  const started = Date.now()
  const prefix = unique('st6-scheduler')
  const repoId = `${prefix}-repo`
  const agentId = `${prefix}-agent`
  await rpc('repo/create', { id: repoId, repoType: 'git', gitUrl: `https://example.invalid/${repoId}.git` })
  await rpc('agent/create', { id: agentId, computerId: env.computerId, runtimeType: 'codebuddy' })

  const recurring = (await rpc('task/create', {
    repoId,
    title: `${prefix} recurring`,
    isRecurring: true,
    recurrenceRule: 'FREQ=SECONDLY;INTERVAL=10',
    dtstart: Date.now() + 150,
    recurringAgentIds: [agentId],
  })).body
  await waitFor('first scheduler recurring trigger', async () => {
    const triggered = eventRows(env, recurring.id).filter((event) => event.type === 'task_triggered')
    assert.equal(triggered.length, 1)
    return triggered[0]
  })
  const firstTriggered = (await rpc('task/get', { id: recurring.id })).body
  assert.deepEqual(firstTriggered.agentIds, [agentId])
  assert(firstTriggered.lastTriggeredAt)
  const firstNextRunAt = firstTriggered.nextRunAt
  await delay(350)
  assert.equal(eventRows(env, recurring.id).filter((event) => event.type === 'task_triggered').length, 1)

  const beforeRestart = {
    lastTriggeredAt: firstTriggered.lastTriggeredAt,
    nextRunAt: firstTriggered.nextRunAt,
    triggerCount: eventRows(env, recurring.id).filter((event) => event.type === 'task_triggered').length,
  }
  await env.stopServer()
  const restartDueAt = Date.now() - 1
  const db = openDb(env)
  try { db.prepare('UPDATE tasks SET nextRunAt=? WHERE id=?').run(restartDueAt, recurring.id) } finally { db.close() }
  await env.startServer()
  await waitFor('scheduler recovery after Server restart', async () => {
    const triggered = eventRows(env, recurring.id).filter((event) => event.type === 'task_triggered')
    assert.equal(triggered.length, 2)
    return triggered[1]
  })
  const afterRestart = (await rpc('task/get', { id: recurring.id })).body
  assert(afterRestart.nextRunAt > restartDueAt)
  await delay(350)
  const triggerCountAfterRepeatedTicks = eventRows(env, recurring.id).filter((event) => event.type === 'task_triggered').length
  assert.equal(triggerCountAfterRepeatedTicks, 2)

  const closed = (await rpc('task/close', { id: recurring.id })).body
  assert.equal(closed.status, 'closed')
  assert.equal(closed.relatedIds.length, 1)
  const nextId = closed.relatedIds[0]
  const next = (await rpc('task/get', { id: nextId })).body
  assert.equal(next.status, 'open')
  assert.equal(next.isRecurring, true)
  assert.equal(next.recurrenceRule, recurring.recurrenceRule)
  assert.equal(next.dtstart, recurring.dtstart)
  assert.deepEqual(next.recurringAgentIds, [agentId])
  assert.deepEqual(next.agentIds, [])
  assert.deepEqual(next.credentialIds, [])
  assert.deepEqual(next.referencedRepoIds, [])
  assert.deepEqual(next.relatedIds, [recurring.id])
  await rpc('task/close', { id: recurring.id })
  assert.deepEqual((await rpc('task/get', { id: recurring.id })).body.relatedIds, [nextId])
  assert.equal((await rpc('task/list', { repoId })).body.items.filter((task) => task.relatedIds.includes(recurring.id)).length, 1)

  const followUpTask = (await rpc('task/create', { repoId, title: `${prefix} auto follow-up` })).body
  await rpc('task/updateAgents', {
    id: followUpTask.id,
    changes: [
      { action: 'assign_agent', agentId },
      { action: 'assign_role', role: 'executor', toAgentId: agentId },
    ],
  })
  await rpc('task/setAutoFollowUp', { id: followUpTask.id, enabled: true })
  const oldActivity = Date.now() - 2_000
  const db2 = openDb(env)
  try { db2.prepare('UPDATE tasks SET autoFollowUpLastActivityAt=? WHERE id=?').run(oldActivity, followUpTask.id) } finally { db2.close() }
  const autoEvent = await waitFor('auto follow-up', async () => {
    const events = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up')
    assert.equal(events.length, 1)
    return events[0]
  })
  await delay(250)
  const autoFollowUpCountAfterRepeatedTicks = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up').length
  assert.equal(autoFollowUpCountAfterRepeatedTicks, 1)

  const reminderTask = (await rpc('task/create', { repoId, title: `${prefix} reply reminder` })).body
  await rpc('task/updateAgents', { id: reminderTask.id, changes: [{ action: 'assign_agent', agentId }] })
  const pending = (await rpc('comment/create', {
    taskId: reminderTask.id,
    content: `@${agentId} deterministic reminder request`,
    attachmentRefs: [],
  })).body
  const pendingEventId = commentEventId(pending)
  const db3 = openDb(env)
  try {
    db3.prepare("UPDATE taskEvents SET createdAt=? WHERE taskId=? AND type='comment' AND id=?")
      .run(Date.now() - 2_000, reminderTask.id, pendingEventId)
  } finally { db3.close() }
  const reminder = await waitFor('reply reminder', async () => {
    const events = eventRows(env, reminderTask.id).filter((event) => event.payload.kind === 'reply_reminder')
    assert.equal(events.length, 1)
    return events[0]
  })
  assert.equal(reminder.payload.agentId, agentId)
  assert.equal(reminder.payload.pendingEventId, pendingEventId)
  assert.equal(reminder.payload.strength, 'strong')
  await delay(250)
  assert.equal(eventRows(env, reminderTask.id).filter((event) => event.payload.kind === 'reply_reminder').length, 1)
  await env.restartServer()
  await delay(250)
  const replyReminderCountAfterRestart = eventRows(env, reminderTask.id).filter((event) => event.payload.kind === 'reply_reminder').length
  const autoFollowUpCountAfterRestart = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up').length
  assert.equal(replyReminderCountAfterRestart, 1)
  assert.equal(autoFollowUpCountAfterRestart, 1)
  const resumedActivity = (await rpc('comment/create', {
    taskId: followUpTask.id,
    content: 'Human activity resumes auto follow-up timer',
    attachmentRefs: [],
  })).body
  const secondAutoEvent = await waitFor('auto follow-up after new activity', async () => {
    const events = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up')
    assert.equal(events.length, 2)
    return events[1]
  })
  await delay(250)
  const autoFollowUpCountAfterNewActivity = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up').length
  assert.equal(autoFollowUpCountAfterNewActivity, 2)
  await env.restartServer()
  await delay(250)
  const autoFollowUpCountAfterSecondRestart = eventRows(env, followUpTask.id).filter((event) => event.payload.kind === 'auto_follow_up').length
  assert.equal(autoFollowUpCountAfterSecondRestart, 2)

  return {
    id: 5,
    name: 'recurring / scheduler / auto-follow-up / reply-reminder',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'real Server scheduler intervals + durable SQLite + real Server restart',
    assertions: [
      'due recurring task triggered exactly once per durable occurrence and restored its configured members',
      'a due occurrence persisted while Server was stopped and triggered exactly once after restart',
      'closing a recurring instance atomically created one linked empty next instance',
      'auto follow-up and reply reminder each emitted once and remained deduplicated across ticks/restart',
    ],
    evidence: {
      recurringTaskId: recurring.id,
      recurringInstanceIds: { current: recurring.id, next: nextId },
      beforeRestart,
      durableDueValueWrittenWhileStopped: restartDueAt,
      firstTriggeredAt: firstTriggered.lastTriggeredAt,
      firstNextRunAt,
      recoveredTriggeredAt: afterRestart.lastTriggeredAt,
      recoveredNextRunAt: afterRestart.nextRunAt,
      triggerCountAfterRepeatedTicks,
      nextInstanceId: nextId,
      nextInstanceCount: 1,
      autoFollowUpEventId: autoEvent.id,
      autoFollowUpCountAfterRepeatedTicks,
      autoFollowUpCountAfterRestart,
      resumedActivityEventId: commentEventId(resumedActivity),
      secondAutoFollowUpEventId: secondAutoEvent.id,
      autoFollowUpCountAfterNewActivity,
      autoFollowUpCountAfterSecondRestart,
      replyReminderEventId: reminder.id,
      pendingEventId,
      replyReminderCountAfterRestart,
    },
    cleanup: { ok: true },
  }
}

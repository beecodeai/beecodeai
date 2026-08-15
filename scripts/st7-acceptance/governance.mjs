import assert from 'node:assert/strict'
import { runCompiledCli } from './cli-matrix.mjs'
import { setupWebapp } from '../p2-acceptance/environment.mjs'
import { buildProviderProfiles } from '../p2-acceptance/scenario-8.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = () => `st7-gov-${process.pid}-${Date.now().toString(36)}`

async function waitFor(label, operation, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw new Error(`${label} timed out: ${lastError instanceof Error ? lastError.message : lastError}`)
}

function parseCliJson(text) {
  if (!text) return null
  return JSON.parse(text.split(/\r?\n/).at(-1))
}

async function activeSession(env, taskId, agentId, excludedId) {
  return waitFor(`active Session for ${agentId}`, async () => {
    const sessions = (await env.rpc('session/list', { taskId, agentId })).body.items
    const active = sessions.find(
      (session) => session.desiredState === 'active' && session.id !== excludedId,
    )
    if (!active) throw new Error('active Session missing')
    if (active.lastStatus === 'failed') throw new Error(`Session ${active.id} failed`)
    return active
  })
}

async function runAgentCli(env, context, args, expectedCode) {
  const result = await runCompiledCli(env, args, { context })
  const payload = parseCliJson(result.status === 0 ? result.stdout : result.stderr)
  if (expectedCode) {
    assert.notEqual(result.status, 0)
    assert.equal(payload?.code, expectedCode)
  } else {
    assert.equal(result.status, 0, result.stderr)
  }
  return { result, payload }
}

async function openTask(env, taskId, title) {
  await setupWebapp(env)
  await env.page.goto(`${env.webappUrl}/home/tasks/${taskId}`)
  await env.page.getByRole('heading', { name: title }).waitFor()
}

async function openAgentSheet(page) {
  await page.getByRole('button', { name: '智能体' }).click()
  await page.getByRole('heading', { name: '@智能体' }).waitFor()
}

async function clickAgentAction(page, label) {
  await openAgentSheet(page)
  await page.getByRole('button', { name: label }).click()
  await page.getByRole('heading', { name: '@智能体' }).waitFor({ state: 'hidden' }).catch(() => undefined)
}

async function humanWorkflow(env, label, expectedStage) {
  await env.page.getByRole('button', { name: /流程|批准实施|验收通过|开启特权/ }).click()
  await env.page.getByRole('button', { name: label, exact: true }).click()
  const responsePromise = env.page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/comment/create') && response.request().method() === 'POST',
  )
  await env.page.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }).click()
  const response = await responsePromise
  assert.equal(response.status(), 200)
  const task = await waitFor(`workflow ${label}`, async () => {
    const current = (await env.rpc('task/get', { id: env.governanceTaskId })).body
    if (current.workflowStage !== expectedStage) throw new Error(current.workflowStage)
    return current
  })
  await env.page.reload()
  await env.page.getByRole('heading', { name: env.governanceTaskTitle }).waitFor()
  return task
}

export async function runGovernanceScenario(env, { acceptedEnvironment } = {}) {
  const prefix = unique()
  const repoId = `${prefix}-repo`
  const executorId = `${prefix}-executor`
  const reviewerId = `${prefix}-reviewer`
  const thirdId = `${prefix}-third`
  const title = `${prefix} governance`
  await env.rpc('repo/create', {
    id: repoId,
    repoType: 'git',
    gitUrl: 'https://github.com/octocat/Hello-World.git',
    branch: 'master',
  })
  const provider = buildProviderProfiles(acceptedEnvironment, `${prefix}-provider`).anthropic
  await env.rpc('modelProvider/create', { id: provider.id, env: provider.env })
  for (const id of [executorId, reviewerId, thirdId]) {
    await env.rpc('agent/create', {
      id,
      computerId: env.computerId,
      runtimeType: 'claude',
      providerId: provider.id,
    })
  }
  const task = (
    await env.rpc('task/create', {
      repoId,
      title,
      description: 'ST-7 治理验收：只回复 ready，不执行工具或外部操作。',
    })
  ).body
  env.governanceTaskId = task.id
  env.governanceTaskTitle = title
  await openTask(env, task.id, title)

  await clickAgentAction(env.page, `添加 ${executorId}`)
  await waitFor('executor member added', async () => {
    const current = (await env.rpc('task/get', { id: task.id })).body
    assert(current.agentIds.includes(executorId))
  })
  await clickAgentAction(env.page, `设 ${executorId} 为执行者`)
  await waitFor('executor role assigned', async () => {
    assert.equal((await env.rpc('task/get', { id: task.id })).body.executorAgentId, executorId)
  })
  await clickAgentAction(env.page, `添加 ${reviewerId}`)
  await waitFor('reviewer member added', async () => {
    assert((await env.rpc('task/get', { id: task.id })).body.agentIds.includes(reviewerId))
  })
  await clickAgentAction(env.page, `设 ${reviewerId} 为审查者`)
  await waitFor('reviewer role assigned', async () => {
    assert.equal((await env.rpc('task/get', { id: task.id })).body.reviewerAgentId, reviewerId)
  })

  const executorSession = await activeSession(env, task.id, executorId)
  const reviewerSession = await activeSession(env, task.id, reviewerId)
  const executorContext = env.encodeSessionContext({
    sessionId: executorSession.id,
    agentId: executorId,
    taskId: task.id,
  })
  const reviewerContext = env.encodeSessionContext({
    sessionId: reviewerSession.id,
    agentId: reviewerId,
    taskId: task.id,
  })

  await clickAgentAction(env.page, `待命 ${reviewerId}`)
  await waitFor('reviewer paused', async () => {
    const current = (await env.rpc('task/get', { id: task.id })).body
    assert(!current.agentIds.includes(reviewerId))
    assert(current.pausedAgentIds.includes(reviewerId))
    const sessions = (await env.rpc('session/list', { taskId: task.id, agentId: reviewerId })).body.items
    assert.equal(sessions.filter((session) => session.desiredState === 'active').length, 0)
  })
  const pausedComment = await runAgentCli(env, reviewerContext, [
    'comment', 'create', '--task-id', task.id, '--content', 'paused reviewer old context remains valid',
  ])
  assert.equal(pausedComment.payload.taskId, task.id)
  await clickAgentAction(env.page, `恢复 ${reviewerId}`)
  const resumedReviewerSession = await activeSession(env, task.id, reviewerId)
  const resumedReviewerContext = env.encodeSessionContext({
    sessionId: resumedReviewerSession.id,
    agentId: reviewerId,
    taskId: task.id,
  })

  const activeBefore = (await env.rpc('session/list', { taskId: task.id, agentId: executorId })).body.items
    .filter((session) => session.desiredState === 'active').length
  await runAgentCli(env, executorContext, [
    'comment', 'create', '--task-id', task.id, '--content', `active [@${executorId}](mention://agent/${executorId})`,
  ])
  const activeAfter = (await env.rpc('session/list', { taskId: task.id, agentId: executorId })).body.items
    .filter((session) => session.desiredState === 'active').length
  assert.equal(activeAfter, activeBefore)

  await runAgentCli(
    env,
    executorContext,
    ['comment', 'create', '--task-id', task.id, '--content', 'executor cannot propose', '--workflow-action', 'propose'],
    'PermissionDenied',
  )
  await runAgentCli(env, resumedReviewerContext, [
    'comment', 'create', '--task-id', task.id, '--content', 'reviewer proposes', '--workflow-action', 'propose',
  ])
  assert.equal((await env.rpc('task/get', { id: task.id })).body.workflowStage, 'proposed')
  await humanWorkflow(env, '批准实施', 'developing')

  await runAgentCli(
    env,
    resumedReviewerContext,
    ['comment', 'create', '--task-id', task.id, '--content', 'reviewer cannot request review', '--workflow-action', 'request-review'],
    'PermissionDenied',
  )
  await runAgentCli(env, executorContext, [
    'comment', 'create', '--task-id', task.id, '--content', 'executor requests review', '--workflow-action', 'request-review',
  ])
  await runAgentCli(
    env,
    executorContext,
    ['comment', 'create', '--task-id', task.id, '--content', 'executor cannot approve', '--workflow-action', 'approve-for-acceptance'],
    'PermissionDenied',
  )
  await runAgentCli(env, resumedReviewerContext, [
    'comment', 'create', '--task-id', task.id, '--content', 'reviewer approves', '--workflow-action', 'approve-for-acceptance',
  ])
  await humanWorkflow(env, '开启特权', 'acceptance')
  assert.equal((await env.rpc('task/get', { id: task.id })).body.privilegedMode, true)
  const done = await humanWorkflow(env, '验收通过', 'done')
  assert.equal(done.privilegedMode, false)

  const events = (await env.rpc('task/getEvents', { taskId: task.id })).body.items
  const workflowActions = events
    .filter((event) => event.type === 'workflow_action')
    .map((event) => event.workflowAction)
  assert.deepEqual(workflowActions, [
    'propose',
    'approve-proposal',
    'request-review',
    'approve-for-acceptance',
    'enter-privileged',
    'accept',
  ])
  return {
    ok: true,
    taskId: task.id,
    participants: { executorId, reviewerId, thirdId },
    sessions: {
      executor: executorSession.id,
      reviewerBeforePause: reviewerSession.id,
      reviewerAfterResume: resumedReviewerSession.id,
    },
    membership: { activeMentionSessionCountBefore: activeBefore, activeMentionSessionCountAfter: activeAfter },
    workflowActions,
    finalStage: done.workflowStage,
    privilegedModeAfterDone: done.privilegedMode,
  }
}

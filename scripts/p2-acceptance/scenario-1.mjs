import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runCommand, serverRoot, setupWebapp } from './environment.mjs'
import { buildProviderProfiles } from './scenario-8.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = () => `st6-${process.pid}-${Date.now().toString(36)}`


export function executorAssignmentChanges(agentId) {
  return [
    { action: 'assign_agent', agentId },
    { action: 'assign_role', role: 'executor', toAgentId: agentId },
  ]
}


async function waitFor(label, operation, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await delay(100)
    }
  }
  throw new Error(`${label} timed out: ${lastError instanceof Error ? lastError.message : lastError}`)
}

async function gh(args, label = `gh ${args.join(' ')}`) {
  return runCommand('gh', args, { label })
}

async function ghJson(args, label) {
  const result = await gh(args, label)
  return result.stdout.trim() ? JSON.parse(result.stdout) : null
}

async function api(method, path, fields = {}) {
  const args = ['api', '--method', method, path]
  for (const [key, value] of Object.entries(fields)) {
    args.push(typeof value === 'boolean' || typeof value === 'number' ? '-F' : '-f', `${key}=${value}`)
  }
  return ghJson(args, `GitHub ${method} ${path}`)
}

async function createBranch(repo, branch, sha) {
  await api('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha })
}

async function commitFile(repo, branch, path, content, message) {
  return api('PUT', `repos/${repo}/contents/${path}`, {
    message,
    content: Buffer.from(content).toString('base64'),
    branch,
  })
}

async function createPullRequest(repo, { title, head, base }) {
  return api('POST', `repos/${repo}/pulls`, {
    title,
    head,
    base,
    body: 'ST-6 real acceptance; this pull request is removed by finally cleanup.',
  })
}

async function githubView(url) {
  return ghJson([
    'pr', 'view', url, '--json',
    'title,state,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,mergeCommit,mergedAt,updatedAt',
  ], `GitHub view ${url}`)
}

function snapshotFacts(value) {
  return {
    title: value.title,
    state: String(value.state).toLowerCase(),
    headLabel: value.head?.label ?? value.headRefName,
    headSha: value.head?.sha ?? value.headRefOid,
    baseLabel: value.base?.label ?? value.baseRefName,
  }
}

function parseCliFailure(error) {
  const stderr = error?.result?.stderr?.trim()
  if (!stderr) throw error
  return JSON.parse(stderr.split(/\r?\n/).at(-1))
}

function daemonRequestCalls(env, path) {
  return Buffer.concat(env.daemon.acceptanceLog ?? [])
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line.includes(`path=${path}`)).length
}

function daemonMergeCalls(env) {
  return daemonRequestCalls(env, '/api/daemon/pullRequest/merge')
}

function systemMergeComments(env, taskId, url) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'), { readonly: true })
  try {
    return db.prepare(
      `SELECT COUNT(*) AS count FROM taskEvents
       WHERE taskId=? AND type='comment' AND authorType='system'
       AND json_extract(payload,'$.pullRequestUrl')=?`,
    ).get(taskId, url).count
  } finally {
    db.close()
  }
}

function agentReplyFacts(env, taskId, afterEventId = 0) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'), { readonly: true })
  try {
    return db
      .prepare(
        `SELECT id,authorId,createdAt FROM taskEvents
         WHERE taskId=? AND type='comment' AND authorType='agent' AND id>? ORDER BY id`,
      )
      .all(taskId, afterEventId)
  } finally {
    db.close()
  }
}

async function waitForManagedTurn(env, taskId, agentId, afterEventId) {
  return waitFor(
    `managed Runtime turn for ${taskId}`,
    async () => {
      const items = (await env.rpc('session/list', { taskId, agentId })).body.items
      assert.equal(items.filter((item) => item.desiredState === 'active').length, 1)
      const session = items.find((item) => item.desiredState === 'active')
      assert.notEqual(session.lastStatus, 'failed')
      assert.equal(session.lastStatus, 'idle')
      const replies = agentReplyFacts(env, taskId, afterEventId)
      assert(replies.length > 0)
      return { session, replies }
    },
    180_000,
  )
}


async function withDuplicateActiveSession(env, sessionId, operation) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'))
  const duplicateId = `${sessionId}-duplicate`
  db.exec('DROP INDEX idx_sessions_active_task_agent')
  try {
    db.prepare(
      `INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,desiredReason,lastStatus,lastStatusAt,createdAt,updatedAt,desiredEndedAt)
       SELECT ?,taskId,agentId,computerId,desiredState,desiredReason,lastStatus,lastStatusAt,createdAt,updatedAt,desiredEndedAt
       FROM sessions WHERE id=?`,
    ).run(duplicateId, sessionId)
    return await operation()
  } finally {
    db.prepare('DELETE FROM sessions WHERE id=?').run(duplicateId)
    db.exec(
      "CREATE UNIQUE INDEX idx_sessions_active_task_agent ON sessions(taskId,agentId) WHERE desiredState='active'",
    )
    db.close()
  }
}

async function deleteRef(repo, branch) {
  await gh(
    ['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`],
    `delete ${branch}`,
  )
}

async function deleteRefIfPresent(repo, branch) {
  try {
    await deleteRef(repo, branch)
  } catch (error) {
    if (!String(error?.result?.stderr).includes('HTTP 422') && !String(error?.result?.stderr).includes('HTTP 404')) {
      throw error
    }
  }
}

export async function waitForGithubMergeable(
  url,
  loadView = githubView,
  timeoutMs = 60_000,
) {
  return waitFor(`GitHub mergeable ${url}`, async () => {
    const view = await loadView(url)
    assert.equal(view.state, 'OPEN')
    assert.equal(view.mergeable, 'MERGEABLE')
    assert(['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(view.mergeStateStatus), view.mergeStateStatus)
    return view
  }, timeoutMs)
}

export async function waitForGithubCleanup(loadOpenPullRequests, loadTemporaryRefs, timeoutMs = 30_000) {
  return waitFor('GitHub cleanup visibility', async () => {
    const [openPullRequests, temporaryRefs] = await Promise.all([
      loadOpenPullRequests(),
      loadTemporaryRefs(),
    ])
    assert.deepEqual(openPullRequests, [])
    assert.deepEqual(temporaryRefs, [])
    return { openPullRequests: 0, temporaryRefs: 0 }
  }, timeoutMs)
}

async function openTask(page, title) {
  const home = page.getByRole('button', { name: '进入首页' })
  if (await home.isVisible().catch(() => false)) await home.click()
  await page.getByText(title, { exact: true }).click()
  await page.getByRole('heading', { name: title }).waitFor()
}

async function openPullRequest(page, repo, number, humanInstruction) {
  const humanComment = page
    .locator('.comment-card-container')
    .filter({ has: page.getByText(humanInstruction, { exact: true }) })
  await humanComment.getByRole('button', { name: `GitHub PR ${repo} ${number}` }).click()
  await page.getByRole('button', { name: '刷新平台状态' }).waitFor()
}

export async function scenario1(env, githubRepo, secrets) {
  const { rpc } = env
  const started = Date.now()
  const runId = unique()
  const prefix = `st6/${runId}`
  const branches = {
    base: `${prefix}/base`,
    merge: `${prefix}/merge-source`,
    human: `${prefix}/human-main-source`,
    agent: `${prefix}/agent-main-source`,
  }
  const lockBranch = 'acceptance/st6-settings-lock'
  const prs = []
  const createdBranches = []
  let settings
  let lockCreated = false
  let humanMainSha
  let mainBefore
  let result
  let failure
  try {
    assert.equal(typeof secrets?.ACCEPTANCE_ANTHROPIC_API_KEY, 'string')
    const repoFacts = await api('GET', `repos/${githubRepo}`)
    assert.equal(repoFacts.default_branch, 'main')
    assert.equal(repoFacts.permissions?.admin, true)
    mainBefore = (await api('GET', `repos/${githubRepo}/git/ref/heads/main`)).object.sha

    for (const branch of Object.values(branches)) {
      await createBranch(githubRepo, branch, mainBefore)
      createdBranches.push(branch)
    }
    await commitFile(githubRepo, branches.merge, `acceptance/${runId}-merge.txt`, `${runId} merge\n`, 'ST-6 temporary-base merge')
    await commitFile(githubRepo, branches.human, `acceptance/${runId}-human.txt`, `${runId} human\n`, 'ST-6 human main merge')
    await commitFile(githubRepo, branches.agent, `acceptance/${runId}-agent.txt`, `${runId} agent\n`, 'ST-6 agent main refusal')

    const mergePr = await createPullRequest(githubRepo, { title: `${runId} temporary base`, head: branches.merge, base: branches.base })
    const humanPr = await createPullRequest(githubRepo, { title: `${runId} human initial`, head: branches.human, base: 'main' })
    const agentPr = await createPullRequest(githubRepo, { title: `${runId} agent main refusal`, head: branches.agent, base: 'main' })
    prs.push(mergePr, humanPr, agentPr)
    await Promise.all(prs.map((pr) => waitForGithubMergeable(pr.html_url)))

    const repoId = `${runId}-repo`
    const agentId = `${runId}-executor`
    const humanTaskTitle = `${runId} human PR acceptance`
    const agentTaskTitle = `${runId} agent CLI acceptance`
    const provider = buildProviderProfiles(secrets, `${runId}-provider`).anthropic
    await rpc('repo/create', { id: repoId, repoType: 'git', gitUrl: `https://github.com/${githubRepo}.git`, branch: 'main' })
    await rpc('modelProvider/create', { id: provider.id, env: provider.env })
    await rpc('agent/create', {
      id: agentId,
      computerId: env.computerId,
      runtimeType: 'claude',
      providerId: provider.id,
    })

    const humanTask = (await rpc('task/create', { repoId, title: humanTaskTitle })).body
    const humanInstruction = `ST-6 human card ${runId}：请只确认已看到这个 PR 链接，不要执行 GitHub 操作。`
    const humanComment = (await rpc('comment/create', {
      taskId: humanTask.id,
      content: `[${humanPr.title}](${humanPr.html_url})\n\n${humanInstruction}`,
    })).body
    const noExecutorViewCalls = daemonRequestCalls(env, '/api/daemon/pullRequest/view')
    const noExecutor = await rpc(
      'pullRequest/view',
      { taskId: humanTask.id, url: humanPr.html_url },
      { expectedCode: 'SessionNotFound' },
    )
    assert.equal(daemonRequestCalls(env, '/api/daemon/pullRequest/view'), noExecutorViewCalls)
    await rpc('task/updateAgents', { id: humanTask.id, changes: executorAssignmentChanges(agentId) })
    const humanTurn = await waitForManagedTurn(env, humanTask.id, agentId, humanComment.id)
    const humanSession = humanTurn.session
    const humanContext = env.encodeSessionContext({
      sessionId: humanSession.id,
      agentId,
      taskId: humanTask.id,
    })

    const agentTask = (await rpc('task/create', {
      repoId,
      title: agentTaskTitle,
      description: '为 compiled CLI PR view/merge 验收准备工作目录；请只回复已准备好，不要执行 GitHub 操作。',
    })).body
    await rpc('task/updateAgents', { id: agentTask.id, changes: executorAssignmentChanges(agentId) })
    const agentTurn = await waitForManagedTurn(env, agentTask.id, agentId, 0)
    const agentSession = agentTurn.session
    const agentContext = env.encodeSessionContext({
      sessionId: agentSession.id,
      agentId,
      taskId: agentTask.id,
    })

    const postTurnPullRequests = []
    for (const pr of prs) {
      const view = await githubView(pr.html_url)
      assert.equal(view.state, 'OPEN')
      assert.equal(view.mergedAt, null)
      assert.equal(
        systemMergeComments(env, humanTask.id, pr.html_url) +
          systemMergeComments(env, agentTask.id, pr.html_url),
        0,
      )
      postTurnPullRequests.push({ number: pr.number, state: view.state, mergedAt: view.mergedAt })
    }
    assert.equal((await api('GET', `repos/${githubRepo}/git/ref/heads/main`)).object.sha, mainBefore)

    const duplicateViewCalls = daemonRequestCalls(env, '/api/daemon/pullRequest/view')
    const duplicate = await withDuplicateActiveSession(env, humanSession.id, () =>
      rpc(
        'pullRequest/view',
        { taskId: humanTask.id, url: humanPr.html_url },
        { expectedCode: 'SessionNotFound' },
      ),
    )
    assert.equal(daemonRequestCalls(env, '/api/daemon/pullRequest/view'), duplicateViewCalls)
    const initialCli = await env.cli(['pr', 'view', '--url', humanPr.html_url], agentContext)
    assert.deepEqual(snapshotFacts(initialCli), snapshotFacts(await githubView(humanPr.html_url)))

    await setupWebapp(env)
    await openTask(env.page, humanTaskTitle)
    await openPullRequest(env.page, githubRepo, humanPr.number, humanInstruction)
    await env.page.getByText(humanPr.title, { exact: true }).waitFor()
    await env.page.getByRole('group', { name: '分支信息' }).getByText('main', { exact: true }).waitFor()

    const refreshedTitle = `${runId} human refreshed`
    await api('PATCH', `repos/${githubRepo}/pulls/${humanPr.number}`, { title: refreshedTitle })
    const refreshedCommit = await commitFile(
      githubRepo,
      branches.human,
      `acceptance/${runId}-human-refresh.txt`,
      `${runId} refresh\n`,
      'ST-6 fresh view change',
    )
    const refreshedSha = refreshedCommit.commit.sha
    await waitFor('GitHub refreshed title and SHA', async () => {
      const view = await githubView(humanPr.html_url)
      assert.equal(view.title, refreshedTitle)
      assert.equal(view.headRefOid, refreshedSha)
      return view
    })
    await waitForGithubMergeable(humanPr.html_url)
    const refreshResponse = env.page.waitForResponse((response) => response.url().endsWith('/api/pullRequest/view'))
    await env.page.getByRole('button', { name: '刷新平台状态' }).click()
    assert.equal((await refreshResponse).status(), 200)
    await env.page.getByText(refreshedTitle, { exact: true }).waitFor()
    await env.page.getByText(refreshedSha.slice(0, 7), { exact: true }).waitFor()
    const refreshedCli = await env.cli(['pr', 'view', '--url', humanPr.html_url], agentContext)
    const refreshedGithub = await githubView(humanPr.html_url)
    assert.deepEqual(snapshotFacts(refreshedCli), snapshotFacts(refreshedGithub))

    const humanMergeResponse = env.page.waitForResponse((response) => response.url().endsWith('/api/pullRequest/merge'))
    await env.page.getByRole('button', { name: '合并 PR' }).click()
    assert.equal((await humanMergeResponse).status(), 200)
    await env.page.getByRole('dialog').getByText('已合并', { exact: true }).waitFor()
    const humanAfter = await githubView(humanPr.html_url)
    assert.equal(humanAfter.state, 'MERGED')
    humanMainSha = (await api('GET', `repos/${githubRepo}/git/ref/heads/main`)).object.sha
    assert.notEqual(humanMainSha, mainBefore)
    assert.equal(systemMergeComments(env, humanTask.id, humanPr.html_url), 1)

    settings = await api('GET', `repos/${githubRepo}`)
    await createBranch(githubRepo, lockBranch, humanMainSha)
    lockCreated = true
    await api('PATCH', `repos/${githubRepo}`, {
      allow_merge_commit: false,
      allow_squash_merge: settings.allow_squash_merge,
      allow_rebase_merge: settings.allow_rebase_merge,
    })
    const locked = await api('GET', `repos/${githubRepo}`)
    assert.equal(locked.allow_merge_commit, false)

    const mergeCallsBefore = daemonMergeCalls(env)
    let agentFailure
    try {
      await env.cli(['pr', 'merge', '--url', agentPr.html_url], agentContext)
      assert.fail('non-privileged agent main merge unexpectedly succeeded')
    } catch (error) {
      agentFailure = parseCliFailure(error)
    }
    assert.equal(agentFailure.code, 'PermissionDenied')
    assert.equal(daemonMergeCalls(env), mergeCallsBefore)
    const agentAfter = await githubView(agentPr.html_url)
    assert.equal(agentAfter.state, 'OPEN')
    assert.equal(agentAfter.mergedAt, null)
    assert.equal((await api('GET', `repos/${githubRepo}/git/ref/heads/main`)).object.sha, humanMainSha)
    assert.equal(systemMergeComments(env, agentTask.id, agentPr.html_url), 0)

    await api('PATCH', `repos/${githubRepo}`, {
      allow_merge_commit: settings.allow_merge_commit,
      allow_squash_merge: settings.allow_squash_merge,
      allow_rebase_merge: settings.allow_rebase_merge,
    })
    const restored = await api('GET', `repos/${githubRepo}`)
    assert.equal(restored.allow_merge_commit, settings.allow_merge_commit)
    assert.equal(restored.allow_squash_merge, settings.allow_squash_merge)
    assert.equal(restored.allow_rebase_merge, settings.allow_rebase_merge)
    await deleteRefIfPresent(githubRepo, lockBranch)
    lockCreated = false

    const temporaryMerge = await env.cli(['pr', 'merge', '--url', mergePr.html_url], agentContext)
    assert.equal(temporaryMerge.outcome, 'merged')
    const temporaryAfter = await githubView(mergePr.html_url)
    assert.equal(temporaryAfter.state, 'MERGED')
    const temporaryBaseSha = (await api(
      'GET',
      `repos/${githubRepo}/git/ref/heads/${branches.base}`,
    )).object.sha
    assert.equal(temporaryBaseSha, temporaryAfter.mergeCommit.oid)
    const temporaryMergeCommit = await api(
      'GET',
      `repos/${githubRepo}/git/commits/${temporaryBaseSha}`,
    )
    assert(temporaryMergeCommit.parents.some((parent) => parent.sha === temporaryAfter.headRefOid))
    assert.equal(systemMergeComments(env, agentTask.id, mergePr.html_url), 1)

    for (const task of [humanTask, agentTask]) {
      await rpc('task/updateAgents', { id: task.id, changes: [{ action: 'pause_agent', agentId }] })
      await waitFor(`executor Session ended for ${task.id}`, async () => {
        const items = (await rpc('session/list', { taskId: task.id, agentId })).body.items
        assert.equal(items.filter((item) => item.desiredState === 'active').length, 0)
      })
    }
    const inactiveViewCalls = daemonRequestCalls(env, '/api/daemon/pullRequest/view')
    const inactive = await rpc(
      'pullRequest/view',
      { taskId: humanTask.id, url: humanPr.html_url },
      { expectedCode: 'SessionNotFound' },
    )
    assert.equal(daemonRequestCalls(env, '/api/daemon/pullRequest/view'), inactiveViewCalls)

    result = {
      id: 1,
      name: 'GitHub PR fresh view and merge',
      ok: true,
      durationMs: Date.now() - started,
      evidence: {
        repository: githubRepo,
        provider: { id: provider.id, runtimeType: 'claude' },
        tasks: {
          human: {
            taskId: humanTask.id,
            sessionId: humanSession.id,
            finalStatusBeforePause: humanSession.lastStatus,
            agentReplyEventIds: humanTurn.replies.map((reply) => reply.id),
          },
          agent: {
            taskId: agentTask.id,
            sessionId: agentSession.id,
            finalStatusBeforePause: agentSession.lastStatus,
            agentReplyEventIds: agentTurn.replies.map((reply) => reply.id),
          },
        },
        fixtureAfterManagedTurns: {
          mainSha: mainBefore,
          pullRequests: postTurnPullRequests,
          systemMergeComments: 0,
        },
        executorResolution: {
          noExecutor: noExecutor.body.code,
          duplicateActive: duplicate.body.code,
          inactive: inactive.body.code,
          daemonViewCalls: 0,
        },
        cliTargets: { viewUrl: humanPr.html_url, mergeUrl: mergePr.html_url },
        initial: snapshotFacts(initialCli),
        refreshed: snapshotFacts(refreshedCli),
        humanMain: { pr: humanPr.number, mainBefore, mainAfter: humanMainSha, systemComments: 1 },
        agentMain: { pr: agentPr.number, code: agentFailure.code, daemonMergeCalls: 0, mainAfter: humanMainSha },
        temporaryBase: {
          pr: mergePr.number,
          state: temporaryAfter.state,
          baseSha: temporaryBaseSha,
          headSha: temporaryAfter.headRefOid,
          mergeCommitSha: temporaryAfter.mergeCommit.oid,
          systemComments: 1,
        },
      },
    }
  } catch (error) {
    failure = error
  }

  const cleanupErrors = []
  if (settings) {
    await api('PATCH', `repos/${githubRepo}`, {
        allow_merge_commit: settings.allow_merge_commit,
        allow_squash_merge: settings.allow_squash_merge,
        allow_rebase_merge: settings.allow_rebase_merge,
    }).catch((error) => cleanupErrors.push(error))
    await api('GET', `repos/${githubRepo}`)
      .then((restored) => {
        assert.equal(restored.allow_merge_commit, settings.allow_merge_commit)
        assert.equal(restored.allow_squash_merge, settings.allow_squash_merge)
        assert.equal(restored.allow_rebase_merge, settings.allow_rebase_merge)
      })
      .catch((error) => cleanupErrors.push(error))
  }
  if (lockCreated) await deleteRefIfPresent(githubRepo, lockBranch).catch((error) => cleanupErrors.push(error))
  for (const pr of prs) {
    try {
      const view = await githubView(pr.html_url)
      if (view.state === 'OPEN') {
        await api('PATCH', `repos/${githubRepo}/pulls/${pr.number}`, { state: 'closed' })
      }
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  for (const branch of createdBranches.reverse()) {
    await deleteRefIfPresent(githubRepo, branch).catch((error) => cleanupErrors.push(error))
  }
  if (result && cleanupErrors.length === 0) {
    try {
      const cleanup = await waitForGithubCleanup(
        () => ghJson([
          'pr',
          'list',
          '--repo',
          githubRepo,
          '--state',
          'open',
          '--search',
          runId,
          '--json',
          'number',
        ]),
        () => api('GET', `repos/${githubRepo}/git/matching-refs/heads/${prefix}`),
      )
      result.evidence.cleanup = {
        ...cleanup,
        mergeSettingsRestored: true,
      }
    } catch (error) {
      cleanupErrors.push(error)
    }
  }
  if (cleanupErrors.length > 0) {
    if (failure) cleanupErrors.unshift(failure)
    throw new AggregateError(cleanupErrors, 'GitHub acceptance or cleanup failed')
  }
  if (failure) throw failure
  return result
}

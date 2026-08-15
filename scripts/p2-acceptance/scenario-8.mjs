export function buildProviderProfiles(secrets, prefix) {
  const anthropicModel = 'deepseek-v4-pro[1m]'
  return {
    anthropic: {
      id: `${prefix}-anthropic`,
      protocol: 'Anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: secrets.ACCEPTANCE_ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: anthropicModel.replace('pro', 'flash'),
        ANTHROPIC_DEFAULT_OPUS_MODEL: anthropicModel,
      },
    },
    openai: {
      id: `${prefix}-openai`,
      protocol: 'OpenAI',
      env: {
        OPENAI_API_KEY: secrets.ACCEPTANCE_OPENAI_API_KEY,
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        OPENAI_MODEL: 'deepseek-v4-pro[1m]',
      },
    },
    openaiResponses: {
      id: `${prefix}-responses`,
      protocol: 'OpenAI',
      env: {
        OPENAI_API_KEY: secrets.ACCEPTANCE_OPENAI_RESPONSE_API_KEY,
        OPENAI_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    },
  }
}

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { serverRoot, setupWebapp } from './environment.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = (prefix) => `${prefix}-${process.pid}-${Date.now().toString(36)}`

function openDb(env) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  return new Database(join(env.root, 'server.db'))
}

async function waitFor(label, operation, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await delay(25)
    }
  }
  throw new Error(`${label} timed out: ${lastError instanceof Error ? lastError.message : lastError}`)
}

async function openProfile(page) {
  const home = page.getByRole('button', { name: '进入首页' })
  if (await home.isVisible().catch(() => false)) await home.click()
  await page.getByRole('button', { name: '我的' }).click()
}

async function openProvider(page, id) {
  await page.getByRole('button', { name: new RegExp(id) }).click()
  await page.getByRole('heading', { name: `编辑 ${id}` }).waitFor()
  await page.getByText('Provider ID 不可修改', { exact: true }).waitFor()
  await page.getByText('环境变量', { exact: true }).waitFor()
}

async function startHangingEndpoint() {
  let requests = 0
  let closedConnections = 0
  const sockets = new Set()
  const server = createServer((request, response) => {
    requests += 1
    sockets.add(request.socket)
    request.socket.once('close', () => {
      closedConnections += 1
      sockets.delete(request.socket)
    })
    request.resume()
    response.on('error', () => undefined)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('timeout endpoint has no TCP address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    get requests() { return requests },
    get closedConnections() { return closedConnections },
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    },
  }
}

async function pathsContaining(root, fragments) {
  const matches = []
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const child = join(path, entry.name)
      if (fragments.some((fragment) => child.includes(fragment))) matches.push(child)
      if (entry.isDirectory()) await walk(child)
    }
  }
  await walk(root)
  return matches
}

async function daemonSessionStatus(env, sessionId) {
  const response = await fetch(`${env.daemonUrl}/api/daemon/session/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': `st6-${Date.now()}` },
    body: JSON.stringify({ sessionIds: [sessionId] }),
  })
  const body = await response.json()
  assert.equal(response.status, 200)
  return body
}

function hiddenSelfTest(env, agentId) {
  const db = openDb(env)
  try {
    return db.prepare(
      `SELECT t.id AS taskId,s.id AS sessionId
       FROM tasks t
       JOIN repos r ON r.id=t.repoId AND r.repoType='systemTest'
       JOIN sessions s ON s.taskId=t.id AND s.agentId=t.executorAgentId
       WHERE t.executorAgentId=? AND t.status='open' AND s.desiredState='active'
       ORDER BY t.createdAt DESC,t.num DESC
       LIMIT 1`,
    ).get(agentId)
  } finally {
    db.close()
  }
}

function hiddenRecordCount(env, taskId, sessionId) {
  const db = openDb(env)
  try {
    return db.prepare(
      `SELECT
        (SELECT count(*) FROM taskEvents WHERE taskId=?) +
        (SELECT count(*) FROM sessions WHERE id=?) +
        (SELECT count(*) FROM tasks WHERE id=?) AS count`,
    ).get(taskId, sessionId, taskId).count
  } finally {
    db.close()
  }
}

export async function scenario8(env, secrets) {
  const { rpc } = env
  const started = Date.now()
  const prefix = unique('st6-selftest')
  const profiles = buildProviderProfiles(secrets, prefix)
  const successProvider = profiles.anthropic
  const timeoutCanary = `${prefix}-timeout-canary`
  const failureCanary = `${prefix}-failure-canary`
  const timeoutEndpoint = await startHangingEndpoint()
  const timeoutProviderId = `${prefix}-timeout`
  const failureProviderId = `${prefix}-failure`
  const failureAgentId = `${prefix}-agent`
  try {
    await rpc('modelProvider/create', { id: successProvider.id, env: successProvider.env })
    await rpc('modelProvider/create', {
      id: timeoutProviderId,
      env: {
        ANTHROPIC_AUTH_TOKEN: timeoutCanary,
        ANTHROPIC_BASE_URL: timeoutEndpoint.url,
        ANTHROPIC_MODEL: 'st6-timeout-model',
      },
    })
    await rpc('modelProvider/create', {
      id: failureProviderId,
      env: { ...successProvider.env, BEECODEAI_ST6_FAILURE_CANARY: failureCanary },
    })
    await rpc('agent/create', {
      id: failureAgentId,
      computerId: env.computerId,
      runtimeType: 'claude',
      providerId: failureProviderId,
    })

    const { page } = env
    await setupWebapp(env)
    await openProfile(page)
    await page.getByText('模型', { exact: true }).click()
    await page.getByRole('heading', { name: '模型' }).waitFor()

    await openProvider(page, successProvider.id)
    const successResponsePromise = page.waitForResponse(
      (response) => response.url().endsWith('/api/modelProvider/selfTest'),
    )
    await page.getByRole('button', { name: '自检', exact: true }).click()
    const successResponse = await successResponsePromise
    assert.equal(successResponse.status(), 200)
    const successBody = await successResponse.json()
    const successResult = successBody.results.find((result) => result.protocol === 'anthropic')
    assert.equal(successResult.status, 'success')
    assert(successResult.latencyMs >= 0)
    assert.equal(typeof successResult.reply, 'string')
    assert(successResult.reply.length > 0)
    await page.getByText('Anthropic 协议：通过', { exact: false }).waitFor()
    await page.getByText(successResult.reply, { exact: true }).waitFor()
    assert(!JSON.stringify(successBody).includes(secrets.ACCEPTANCE_ANTHROPIC_API_KEY))

    await page.getByRole('button', { name: '返回' }).click()
    await page.getByRole('heading', { name: '模型' }).waitFor()
    await openProvider(page, timeoutProviderId)
    const timeoutStarted = Date.now()
    const timeoutResponsePromise = page.waitForResponse(
      (response) => response.url().endsWith('/api/modelProvider/selfTest'),
    )
    await page.getByRole('button', { name: '自检', exact: true }).click()
    const timeoutResponse = await timeoutResponsePromise
    const timeoutDurationMs = Date.now() - timeoutStarted
    assert.equal(timeoutResponse.status(), 200)
    const timeoutBody = await timeoutResponse.json()
    const timeoutResult = timeoutBody.results.find((result) => result.protocol === 'anthropic')
    assert.equal(timeoutResult.status, 'failed')
    assert.equal(timeoutResult.error.code, 'Timeout')
    assert.equal(timeoutResult.error.message, '自测试请求超时')
    assert(timeoutDurationMs >= 24_000 && timeoutDurationMs < 30_000)
    await page.getByText('Anthropic 协议：失败', { exact: false }).waitFor()
    await page.getByText('自测试请求超时', { exact: true }).waitFor()
    await waitFor('timeout upstream connection close', () => {
      assert.equal(timeoutEndpoint.requests, 1)
      assert.equal(timeoutEndpoint.closedConnections, 1)
      return true
    }, 2_000)
    assert(!JSON.stringify(timeoutBody).includes(timeoutCanary))
    assert(!(await page.locator('body').innerText()).includes(timeoutCanary))

    await page.getByRole('button', { name: '返回' }).click()
    await page.getByRole('heading', { name: '模型' }).waitFor()
    await page.getByRole('button', { name: '返回' }).click()
    await page.getByText('Agent', { exact: true }).click()
    await page.getByRole('heading', { name: 'Agent' }).waitFor()
    await page.getByRole('button', { name: `打开 Agent ${failureAgentId}` }).click()
    await page.getByRole('heading', { name: failureAgentId }).waitFor()

    const failureResponsePromise = page.waitForResponse(
      (response) => response.url().endsWith('/api/agent/selfTest'),
    )
    const failureStarted = Date.now()
    await page.getByRole('button', { name: '自检', exact: true }).click()
    const hidden = await waitFor('hidden Agent self-test records', () => {
      const value = hiddenSelfTest(env, failureAgentId)
      assert(value)
      return value
    }, 10_000)
    const failureResponse = await failureResponsePromise
    const failureDurationMs = Date.now() - failureStarted
    assert(failureDurationMs < 30_000)
    assert.equal(failureResponse.status(), 504)
    const failureBody = await failureResponse.json()
    assert.equal(failureBody.code, 'OutcomeUnknown')
    assert.equal(failureBody.message, 'Agent self-test Runtime preparation outcome is unknown')
    await page.getByText('Agent self-test Runtime preparation outcome is unknown', { exact: true }).waitFor()
    await page.getByRole('button', { name: '自检', exact: true }).waitFor({ state: 'visible' })
    assert.equal(await page.getByRole('button', { name: '自检', exact: true }).isEnabled(), true)
    assert.equal(await page.getByText('自检结果', { exact: true }).count(), 0)
    assert.equal(hiddenRecordCount(env, hidden.taskId, hidden.sessionId), 0)
    const daemonAfterCleanup = await daemonSessionStatus(env, hidden.sessionId)
    assert.deepEqual(daemonAfterCleanup.sessions, [
      { sessionId: hidden.sessionId, runtimePresent: false, lastStatus: 'not_running' },
    ])
    const daemonSessionAssetsAfterCleanup = await pathsContaining(join(env.root, 'daemon'), [
      hidden.sessionId,
      failureAgentId,
    ])
    assert.deepEqual(daemonSessionAssetsAfterCleanup, [])
    const failureVisibleText = await page.locator('body').innerText()
    assert(!failureVisibleText.includes(failureCanary))
    assert(!JSON.stringify(failureBody).includes(failureCanary))

    return {
      id: 8,
      name: 'Provider / Agent self-test',
      ok: true,
      durationMs: Date.now() - started,
      productPath: 'visible Provider edit and Agent detail actions through real Server, Daemon and Runtime Worker',
      assertions: [
        'Provider edit self-test returned a real Anthropic reply and rendered the matching success result',
        'Provider timeout completed at the 25 second deadline, rendered the failure and closed the upstream connection',
        'Agent detail rendered the real Runtime preparation failure and cleanup removed the hidden Server and Daemon state',
      ],
      evidence: {
        providerId: successProvider.id,
        providerProtocol: successResult.protocol,
        providerModel: successResult.model,
        providerLatencyMs: successResult.latencyMs,
        timeoutProviderId,
        timeoutDurationMs,
        timeoutCode: timeoutResult.error.code,
        timeoutConnectionClosed: true,
        failureAgentId,
        failureRequestId: failureResponse.request().headers()['x-request-id'],
        failureDurationMs,
        failureCode: failureBody.code,
        hiddenTaskId: hidden.taskId,
        hiddenSessionId: hidden.sessionId,
        hiddenRecordsAfterCleanup: 0,
        daemonRuntimeAfterCleanup: daemonAfterCleanup.sessions[0],
        daemonSessionAssetsAfterCleanup,
      },
      cleanup: { ok: true },
    }
  } finally {
    await timeoutEndpoint.close()
  }
}

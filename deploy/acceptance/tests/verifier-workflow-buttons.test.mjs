import assert from 'node:assert/strict'
import process from 'node:process'
import test from 'node:test'
import { buildDaemonRuntimeConfiguration } from '../environment/product-config.mjs'
import {
  createSerialSessionGate,
  createWorkflowButtonsClient,
  createWorkflowButtonsVerifier,
} from '../verifier/workflow-buttons.mjs'

function createFakeClient() {
  let activeSessions = 0
  let maxActiveSessions = 0
  const closed = []
  return {
    get activeSessions() {
      return activeSessions
    },
    get maxActiveSessions() {
      return maxActiveSessions
    },
    closed,
    async createTask(title) {
      activeSessions += 2
      maxActiveSessions = Math.max(maxActiveSessions, activeSessions)
      return { taskId: title, executorSessionId: 11, reviewerSessionId: 12 }
    },
    async closeTask(taskId) {
      closed.push(taskId)
      activeSessions -= 2
    },
  }
}

test('runCase closes the task on success', async () => {
  const client = createFakeClient()
  const verifier = createWorkflowButtonsVerifier({ client })
  const result = await verifier.runCase('ok', async (task) => task.taskId)
  assert.equal(result, 'ok')
  assert.deepEqual(client.closed, ['ok'])
  assert.equal(client.activeSessions, 0)
})

test('runCase closes the task when the case throws', async () => {
  const client = createFakeClient()
  const verifier = createWorkflowButtonsVerifier({ client })
  await assert.rejects(
    verifier.runCase('bad', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.deepEqual(client.closed, ['bad'])
  assert.equal(client.activeSessions, 0)
})

test('serial gate keeps concurrent sessions at most 2', async () => {
  const client = createFakeClient()
  const verifier = createWorkflowButtonsVerifier({ client })
  await Promise.all([
    verifier.runCase('a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }),
    verifier.runCase('b', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }),
    verifier.runCase('c', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }),
  ])
  assert.equal(client.closed.length, 3)
  assert.ok(client.maxActiveSessions <= 2, 'max active sessions ' + client.maxActiveSessions)
})

test('gate rejects a task that needs more sessions than the cap', () => {
  assert.throws(
    () => createSerialSessionGate({ maxSessions: 1, sessionsPerTask: 2 }),
    /cannot exceed/,
  )
})

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('createTask closes the task when waitSession fails', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/api/')[1]
    const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null
    calls.push({ method, body })
    if (method === 'task/create') return jsonResponse({ id: 99 })
    return jsonResponse({})
  }
  try {
    const client = createWorkflowButtonsClient({
      serverUrl: 'http://acceptance.test',
      computerToken: 'computer-token',
      waitSession: async () => {
        throw new Error('session timeout 99/1')
      },
    })
    await assert.rejects(client.createTask('leak-check'), /session timeout/)
    const closeCall = calls.find((call) => call.method === 'task/close')
    assert.deepEqual(closeCall && closeCall.body, { id: 99 })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('acceptance daemon env uses 300s idle timeout as fallback', () => {
  const configuration = buildDaemonRuntimeConfiguration(
    { daemonServerUrl: 'http://127.0.0.1:41001', daemonBindHost: '127.0.0.1', daemonPort: 41002 },
    { daemonDataRoot: '/tmp/runtime-test/daemon' },
    { computerId: 42, serverUrl: 'http://127.0.0.1:41001', computerToken: '42.' + 'x'.repeat(43) },
  )
  assert.equal(
    configuration.env.BEECODEAI_IDLE_TIMEOUT_MS,
    process.env.BEECODEAI_IDLE_TIMEOUT_MS ?? '300000',
  )
})

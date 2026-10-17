import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyCliEndpointRouting } from '../verifier/cli-routing.mjs'

function factFor(args, requestId) {
  if (args[0] === 'task') {
    return { endpointRole: 'server', requestId, method: 'POST', path: '/api/task/list', status: 200 }
  }
  if (args[0] === 'runtime') {
    return {
      endpointRole: 'daemon',
      requestId,
      method: 'POST',
      path: '/api/daemon/runtime/runtimeInfo',
      status: 200,
    }
  }
  return {
    endpointRole: 'daemon',
    requestId,
    method: 'POST',
    path: '/api/daemon/runtime/resource',
    status: 200,
  }
}

function stubTripwire({ connections = 0, requests = 0 } = {}) {
  return async () => ({
    url: 'http://127.0.0.1:1',
    connections,
    requests,
    close: async () => {},
  })
}

const context = {
  serverUrl: 'http://127.0.0.1:1001',
  daemonUrl: 'http://127.0.0.1:1002',
  sessionId: 1,
  agentId: 2,
  taskId: 3,
  computerToken: '1.' + 'a'.repeat(43),
}

test('verifies both directions and reports exactly one correct request', async () => {
  const facts = []
  let n = 0
  const runCli = async (args) => {
    facts.push(factFor(args, `r${++n}`))
    return {}
  }

  const evidence = await verifyCliEndpointRouting({
    context,
    runCli,
    readFacts: async () => facts,
    startTripwire: stubTripwire(),
    factTimeoutMs: 100,
  })

  assert.deepEqual(
    evidence.map((item) => [item.category, item.expectedTarget, item.requestCount]),
    [
      ['task', 'server', 1],
      ['runtime', 'daemon', 1],
      ['resource', 'daemon', 1],
    ],
  )
})

test('fails when the CLI reaches the wrong endpoint', async () => {
  await assert.rejects(
    verifyCliEndpointRouting({
      context,
      runCli: async () => {
        throw new Error('tripwire returned no JSON')
      },
      readFacts: async () => [],
      startTripwire: stubTripwire({ connections: 1, requests: 1 }),
      factTimeoutMs: 100,
    }),
    /CLI task reached the wrong endpoint/,
  )
})

test('fails explicitly when no matching request fact appears', async () => {
  await assert.rejects(
    verifyCliEndpointRouting({
      context,
      runCli: async () => ({}),
      readFacts: async () => [],
      startTripwire: stubTripwire(),
      factTimeoutMs: 15,
    }),
    /CLI task request fact deadline exceeded/,
  )
})

test('does not count a pre-existing request as this run\'s request', async () => {
  const facts = [
    { endpointRole: 'server', requestId: 'old', method: 'POST', path: '/api/task/list', status: 200 },
  ]
  await assert.rejects(
    verifyCliEndpointRouting({
      context,
      runCli: async () => ({}),
      readFacts: async () => facts,
      startTripwire: stubTripwire(),
      factTimeoutMs: 15,
    }),
    /CLI task request fact deadline exceeded/,
  )
})

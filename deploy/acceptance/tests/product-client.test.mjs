import assert from 'node:assert/strict'
import test from 'node:test'
import { ProductClient } from '../verifier/product-client.mjs'

test('uses the canonical Server RPC endpoint and returns JSON', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async (url, init) => {
      calls.push([url, init])
      return Response.json({ id: 7 })
    },
  })

  assert.deepEqual(await client.rpc('task/get', { id: 7 }), { id: 7 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'http://127.0.0.1:41001/api/task/get')
  assert.deepEqual(JSON.parse(calls[0][1].body), { id: 7 })
})

test('never retries a dangerous acceptance control call', async () => {
  let calls = 0
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async () => {
      calls += 1
      throw new TypeError('connection reset')
    },
  })

  await assert.rejects(
    client.terminateDaemon({
      computerId: 1,
      daemonInstanceId: 'old-generation',
    }),
    /OutcomeUnknown/,
  )
  assert.equal(calls, 1)
})

test('preserves the canonical RPC error code for readiness decisions', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async () =>
      Response.json(
        { code: 'MessageStoreNotFound', message: 'Message Store not found: 9' },
        { status: 404 },
      ),
  })

  const error = await client.sessionStatus(9).catch((caught) => caught)

  assert.equal(error.code, 'MessageStoreNotFound')
  assert.match(error.message, /Message Store not found/)
})

test('preserves structured RPC error data for bounded registration convergence', async () => {
  const data = {
    reason: 'endpoint_identity_mismatch',
    expectedInstanceId: 'old',
    actualInstanceId: 'new',
  }
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async () =>
      Response.json(
        { code: 'InvalidDaemonResponse', message: 'identity mismatch', data },
        { status: 502 },
      ),
  })

  const error = await client.computerStatus(9).catch((caught) => caught)
  assert.equal(error.code, 'InvalidDaemonResponse')
  assert.equal(error.acceptanceStatus, 'invalid')
  assert.deepEqual(error.data, data)
})

test('marks non-JSON Server responses as acceptance invalid', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async () => new Response('<html>proxy error</html>', { status: 502 }),
  })

  const error = await client.computerStatus(9).catch((caught) => caught)
  assert.equal(error.acceptanceStatus, 'invalid')
})

test('downloads a canonical Workfile reference through Server', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async (url) => {
      assert.equal(url, 'http://127.0.0.1:41001/api/workfile/4/9.txt')
      return new Response('FILE 4321', {
        headers: { 'content-type': 'text/plain' },
      })
    },
  })

  assert.equal(await client.readWorkfile('mention://workfile/4/9.txt'), 'FILE 4321')
  await assert.rejects(client.readWorkfile('file:///tmp/result.txt'), /Workfile reference/)
})

test('exposes the canonical product operations used by the Runtime suite', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async (url, init) => {
      calls.push([url, JSON.parse(init.body)])
      return Response.json({ ok: true })
    },
  })

  await client.createProvider({ name: 'p', env: { TOKEN: 'secret' } })
  await client.createAgent({
    name: 'a',
    computerId: 2,
    runtimeType: 'claude',
    providerId: 3,
  })
  await client.createRepo({ name: 'r', computerId: 2, localPath: '/repo' })
  await client.createTask({ repoId: 4, title: 't' })
  await client.createComment({ taskId: 5, content: 'prompt' })
  await client.taskEvents(5, 7)
  await client.sessions({ taskId: 5, agentId: 6 })
  await client.session(8)
  await client.sessionStatus(8)
  await client.interruptSession(8)
  await client.closeSession(8)
  await client.serverHealth()
  await client.computerStatus(2)
  await client.computer(2)
  await client.runtimeInfo(2)

  assert.deepEqual(
    calls.map(([url, body]) => [url.split('/api/')[1], body]),
    [
      ['modelProvider/create', { name: 'p', env: { TOKEN: 'secret' } }],
      ['agent/create', { name: 'a', computerId: 2, runtimeType: 'claude', providerId: 3 }],
      [
        'repo/create',
        {
          name: 'r',
          repoType: 'local_path',
          computerId: 2,
          localPath: '/repo',
        },
      ],
      ['task/create', { repoId: 4, title: 't' }],
      ['comment/create', { taskId: 5, content: 'prompt' }],
      ['task/getEvents', { taskId: 5, afterEventId: 7 }],
      ['session/list', { taskId: 5, agentId: 6 }],
      ['session/get', { sessionId: 8 }],
      ['session/status', { sessionId: 8 }],
      ['session/interrupt', { sessionId: 8 }],
      ['session/close', { sessionId: 8 }],
      ['server/health', {}],
      ['computer/status', { computerId: 2 }],
      ['computer/get', { id: 2 }],
      ['computer/runtimeInfo', { computerId: 2 }],
    ],
  )
})

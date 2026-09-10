import assert from 'node:assert/strict'
import test from 'node:test'
import { ProductClient } from '../verifier/product-client.mjs'

test('uses the canonical Server RPC endpoint and returns JSON', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async (url, init) => {
      calls.push([url, init])
      return Response.json({ id: 7 })
    },
  })

  assert.deepEqual(await client.rpc('task/get', { id: 7 }), { id: 7 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'http://127.0.0.1:41001/api/task/get')
  assert.equal(calls[0][1].headers.authorization, 'Bearer session-token')
  assert.deepEqual(JSON.parse(calls[0][1].body), { id: 7 })
})

test('keeps public Server health free of implicit Bearer authentication', async () => {
  let headers
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async (_url, init) => {
      headers = init.headers
      return Response.json({ ready: true })
    },
  })

  await client.serverHealth()
  assert.equal(headers.authorization, undefined)
})

test('never retries a dangerous acceptance control call', async () => {
  let calls = 0
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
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
    token: 'session-token',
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
    expectedInstanceId: 'new',
    actualInstanceId: 'old',
  }
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async () =>
      Response.json(
        { code: 'DaemonInstanceMismatch', message: 'identity mismatch', data },
        { status: 409 },
      ),
  })

  const error = await client.computerStatus(9).catch((caught) => caught)
  assert.equal(error.code, 'DaemonInstanceMismatch')
  assert.equal(error.acceptanceStatus, undefined)
  assert.deepEqual(error.data, data)
})

test('recognizes a structured RPC error on any failed HTTP status', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async () =>
      Response.json(
        {
          code: 'DaemonInstanceMismatch',
          message: 'identity mismatch',
          data: { expectedInstanceId: 'new', actualInstanceId: 'old' },
        },
        { status: 418 },
      ),
  })

  const error = await client.computerStatus(9).catch((caught) => caught)
  assert.equal(error.code, 'DaemonInstanceMismatch')
  assert.deepEqual(error.data, { expectedInstanceId: 'new', actualInstanceId: 'old' })
})

test('treats a 2xx JSON body as success without scanning for an error envelope', async () => {
  const body = { code: 'DisplayCode', message: 'ready' }
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async () => Response.json(body),
  })

  assert.deepEqual(await client.computerStatus(9), body)
})

test('marks non-JSON Server responses as acceptance invalid', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async () => new Response('<html>proxy error</html>', { status: 502 }),
  })

  const error = await client.computerStatus(9).catch((caught) => caught)
  assert.equal(error.acceptanceStatus, 'invalid')
})

test('downloads a canonical Workfile through a Session-scoped access URL', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
    fetchImpl: async (url, init) => {
      calls.push([url, init])
      if (url.endsWith('/api/file/createAccessUrl')) {
        return Response.json({
          accessPath: '/api/workfile/4/9.txt?accessToken=4.test-access-token',
        })
      }
      return new Response('FILE 4321', {
        headers: { 'content-type': 'text/plain' },
      })
    },
  })

  assert.equal(await client.readWorkfile('mention://workfile/4/9.txt'), 'FILE 4321')
  assert.equal(calls[0][0], 'http://127.0.0.1:41001/api/file/createAccessUrl')
  assert.equal(calls[0][1].headers.authorization, 'Bearer session-token')
  assert.deepEqual(JSON.parse(calls[0][1].body), { ref: 'mention://workfile/4/9.txt' })
  assert.equal(
    calls[1][0],
    'http://127.0.0.1:41001/api/workfile/4/9.txt?accessToken=4.test-access-token',
  )
  assert.equal(calls[1][1], undefined)
  await assert.rejects(client.readWorkfile('file:///tmp/result.txt'), /Workfile reference/)
  for (const accessPath of ['https://other.invalid/file', '//other.invalid/file', 'api/file']) {
    const invalid = new ProductClient({
      serverUrl: 'http://127.0.0.1:41001',
      token: 'session-token',
      fetchImpl: async () => Response.json({ accessPath }),
    })
    await assert.rejects(invalid.readWorkfile('mention://workfile/4/9.txt'), /accessPath/)
  }
  for (const accessPath of [
    '/api/file/access/test-access-token',
    '/api/attachment/20260905/file.txt?accessToken=4.test-access-token',
    '/api/workfile/4/10.txt?accessToken=4.test-access-token',
    '/api/workfile/4/9.txt%2Fother?accessToken=4.test-access-token',
  ]) {
    const wrongWorkfile = new ProductClient({
      serverUrl: 'http://127.0.0.1:41001',
      token: 'session-token',
      fetchImpl: async () => Response.json({ accessPath }),
    })
    await assert.rejects(
      wrongWorkfile.readWorkfile('mention://workfile/4/9.txt'),
      /different Workfile/,
    )
  }
})

test('exposes the canonical product operations used by the Runtime suite', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    token: 'session-token',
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
  await client.installRuntime(2, 'deepseekharness')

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
      ['computer/runtimeInstall', { computerId: 2, runtimeType: 'deepseekharness' }],
    ],
  )
})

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
    client.terminateDaemon({ computerId: 1, daemonInstanceId: 'old-generation' }),
    /OutcomeUnknown/,
  )
  assert.equal(calls, 1)
})

test('downloads a canonical Workfile reference through Server', async () => {
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41001',
    fetchImpl: async (url) => {
      assert.equal(url, 'http://127.0.0.1:41001/api/workfile/4/9.txt')
      return new Response('FILE 4321', { headers: { 'content-type': 'text/plain' } })
    },
  })

  assert.equal(await client.readWorkfile('mention://workfile/4/9.txt'), 'FILE 4321')
  await assert.rejects(client.readWorkfile('file:///tmp/result.txt'), /Workfile reference/)
})

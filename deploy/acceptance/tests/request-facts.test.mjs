import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  parseRequestFacts,
  readRequestFacts,
  waitForRequestFact,
} from '../verifier/request-facts.mjs'

test('parses server JSON access log lines into request facts', () => {
  const facts = parseRequestFacts(
    [
      '{"level":"info","requestId":"srv-1","http":"out","method":"POST","path":"/api/comment/create","status":200,"durationMs":12,"respBytes":34}',
      '{"level":"info","requestId":"srv-2","http":"in","method":"POST","path":"/api/comment/create"}',
      '[2026-12-07 02:14:20.576+08:00] {"level":"info","requestId":"srv-4","http":"out","method":"POST","path":"/api/task/list","status":200}',
      '[2026-12-07 02:14:21.100+08:00] [INFO] rid=d-5 http=out method=POST path=/api/daemon/runtime/runtimeInfo status=200 durationMs=3 respBytes=99',
      'not json',
      '{"level":"error","requestId":"srv-3","http":"out","method":"POST","path":"/api/x","status":500}',
    ].join('\n'),
    'server',
  )

  assert.deepEqual(facts, [
    {
      endpointRole: 'server',
      requestId: 'srv-1',
      method: 'POST',
      path: '/api/comment/create',
      status: 200,
    },
    {
      endpointRole: 'server',
      requestId: 'srv-4',
      method: 'POST',
      path: '/api/task/list',
      status: 200,
    },
    { endpointRole: 'server', requestId: 'srv-3', method: 'POST', path: '/api/x', status: 500 },
  ])
})

test('parses daemon text access log lines and tolerates body/stream suffixes', () => {
  const facts = parseRequestFacts(
    [
      '[INFO] rid=d-1 http=out method=POST path=/api/daemon/runtime/runtimeInfo status=200 durationMs=3 respBytes=99',
      '[WARN] rid=d-2 http=out method=GET path=/api/daemon/session/gitStatus status=404 durationMs=1 respBytes=12 body=oops bodyTruncated=false',
      '[INFO] rid=d-3 http=out method=GET path=/api/daemon/status status=200 durationMs=0 sentBytes=10 termination=cancelled',
      '[INFO] rid=d-4 http=in method=POST path=/api/daemon/x reqBytes=1 client=-',
      '2026-12-07 02:27:39.439+08:00 [INFO] rid=d-5 http=out method=POST path=/api/daemon/runtime/resource status=200 durationMs=1 respBytes=16',
      'garbage',
    ].join('\n'),
    'daemon',
  )

  assert.deepEqual(facts, [
    {
      endpointRole: 'daemon',
      requestId: 'd-1',
      method: 'POST',
      path: '/api/daemon/runtime/runtimeInfo',
      status: 200,
    },
    {
      endpointRole: 'daemon',
      requestId: 'd-2',
      method: 'GET',
      path: '/api/daemon/session/gitStatus',
      status: 404,
    },
    {
      endpointRole: 'daemon',
      requestId: 'd-3',
      method: 'GET',
      path: '/api/daemon/status',
      status: 200,
    },
    {
      endpointRole: 'daemon',
      requestId: 'd-5',
      method: 'POST',
      path: '/api/daemon/runtime/resource',
      status: 200,
    },
  ])
})

test('a partially written final line does not produce a fact', () => {
  const facts = parseRequestFacts(
    '[INFO] rid=d-1 http=out method=POST path=/api/daemon/status status=20',
    'daemon',
  )
  assert.deepEqual(facts, [])
})

test('rejects an unknown endpoint role', () => {
  assert.throws(() => parseRequestFacts('', 'worker'), /endpointRole must be server or daemon/)
})

test('readRequestFacts returns an empty list when the log file does not exist', () => {
  const facts = readRequestFacts({
    logPath: join(tmpdir(), 'beecodeai-missing-log-does-not-exist.log'),
    endpointRole: 'server',
  })
  assert.deepEqual(facts, [])
})

test('waitForRequestFact waits for a matching fact to appear', async () => {
  let facts = []
  const read = async () => facts
  const pending = waitForRequestFact(read, (fact) => fact.path === '/api/daemon/status', {
    timeoutMs: 1000,
    intervalMs: 5,
  })
  setTimeout(() => {
    facts = [{ endpointRole: 'daemon', requestId: 'd-1', method: 'GET', path: '/api/daemon/status', status: 200 }]
  }, 10)

  assert.deepEqual(await pending, [
    { endpointRole: 'daemon', requestId: 'd-1', method: 'GET', path: '/api/daemon/status', status: 200 },
  ])
})

test('waitForRequestFact fails explicitly on timeout', async () => {
  await assert.rejects(
    waitForRequestFact(async () => [], () => true, {
      timeoutMs: 15,
      intervalMs: 5,
      label: 'CLI routing fact',
    }),
    /CLI routing fact deadline exceeded/,
  )
})

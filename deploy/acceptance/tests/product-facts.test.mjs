import assert from 'node:assert/strict'
import test from 'node:test'
import { assertReplayPrefix, waitForProductFact } from '../verifier/product-facts.mjs'

test('polls until a product fact is present', async () => {
  let calls = 0
  const result = await waitForProductFact(
    async () => {
      calls += 1
      return calls === 3 ? { ready: true } : undefined
    },
    { timeoutMs: 100, intervalMs: 1, label: 'fixture' },
  )
  assert.deepEqual(result, { ready: true })
  assert.equal(calls, 3)
})

test('fails with the named product fact deadline', async () => {
  await assert.rejects(
    waitForProductFact(async () => undefined, {
      timeoutMs: 5,
      intervalMs: 1,
      label: 'Daemon generation',
    }),
    /Daemon generation deadline exceeded/,
  )
})

test('requires replay to preserve every previously observed event exactly once and in order', () => {
  const before = [
    { sessionId: 1, seq: 2, type: 'UserPrompt', data: { text: 'a' } },
    { sessionId: 1, seq: 4, type: 'SDKMessage', data: { type: 'assistant' } },
  ]
  assert.doesNotThrow(() => assertReplayPrefix([...before, { sessionId: 1, seq: 6 }], before))
  assert.throws(() => assertReplayPrefix([before[1]], before), /replay/)
  assert.throws(() => assertReplayPrefix([before[0], before[0], before[1]], before), /replay/)
  assert.throws(
    () => assertReplayPrefix([...before, before[0]], before),
    /duplicate Session event/,
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { readRuntimeInfoWithConvergence } from '../verifier/runtime-info.mjs'

function rpcError(code) {
  const error = new Error(code)
  error.code = code
  return error
}

test('retries only OutcomeUnknown until the read converges', async () => {
  let calls = 0
  const client = {
    async runtimeInfo() {
      calls += 1
      if (calls < 3) throw rpcError('OutcomeUnknown')
      return { items: [] }
    },
  }
  const waits = []
  assert.deepEqual(
    await readRuntimeInfoWithConvergence(client, 7, {
      wait: async (ms) => waits.push(ms),
    }),
    { items: [] },
  )
  assert.equal(calls, 3)
  assert.deepEqual(waits, [250, 250])
})

test('reports a persistent unknown read as acceptance unavailable', async () => {
  let time = 0
  const client = {
    runtimeInfo: async () => {
      throw rpcError('OutcomeUnknown')
    },
  }
  await assert.rejects(
    readRuntimeInfoWithConvergence(client, 7, {
      timeoutMs: 10,
      now: () => time,
      wait: async () => {
        time = 10
      },
    }),
    (error) => error.acceptanceStatus === 'unavailable',
  )
})

test('does not retry structural Runtime inventory errors', async () => {
  let calls = 0
  const client = {
    runtimeInfo: async () => {
      calls += 1
      throw rpcError('InvalidDaemonResponse')
    },
  }
  await assert.rejects(readRuntimeInfoWithConvergence(client, 7), /InvalidDaemonResponse/)
  assert.equal(calls, 1)
})

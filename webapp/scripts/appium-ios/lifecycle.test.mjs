import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  cleanupToolchain,
  stopOwnedProcesses,
  waitForProcessExit,
  waitForWebViewContext,
} from './lifecycle.mjs'

test('WEBVIEW readiness ignores unrelated contexts and stops after the first match', async () => {
  const replies = [['NATIVE_APP'], ['NATIVE_APP', 'WEBVIEW_1'], ['WEBVIEW_must-not-be-read']]
  let reads = 0
  const switched = []
  let time = 0
  const context = await waitForWebViewContext({
    getContexts: async () => replies[reads++],
    switchContext: async (value) => switched.push(value),
    timeoutMs: 10,
    pollMs: 1,
    now: () => time,
    delay: async (milliseconds) => {
      time += milliseconds
    },
  })
  assert.equal(context, 'WEBVIEW_1')
  assert.equal(reads, 2)
  assert.deepEqual(switched, ['WEBVIEW_1'])
})

test('WEBVIEW readiness fails at its bounded deadline', async () => {
  let time = 0
  let reads = 0
  await assert.rejects(
    waitForWebViewContext({
      getContexts: async () => {
        reads += 1
        return ['NATIVE_APP']
      },
      switchContext: async () => assert.fail('must not switch'),
      timeoutMs: 2,
      pollMs: 1,
      now: () => time,
      delay: async (milliseconds) => {
        time += milliseconds
      },
    }),
    /within 2ms/,
  )
  assert.equal(reads, 3)
})

test('owned process cleanup waits for normal exit without terminating', async () => {
  const replies = [[{ pid: 10 }], []]
  const terminated = []
  let time = 0
  await stopOwnedProcesses({
    listOwnedProcesses: async () => replies.shift() ?? [],
    terminateProcess: async (pid) => terminated.push(pid),
    now: () => time,
    delay: async (milliseconds) => {
      time += milliseconds
    },
  })
  assert.deepEqual(terminated, [])
})

test('owned process cleanup terminates only reported processes at timeout', async () => {
  let reads = 0
  const terminated = []
  await stopOwnedProcesses({
    listOwnedProcesses: async () => {
      reads += 1
      if (reads > 1) return []
      return [{ pid: 20 }, { pid: 21 }]
    },
    terminateProcess: async (pid) => terminated.push(pid),
    timeoutMs: 0,
  })
  assert.deepEqual(terminated, [20, 21])
})

test('owned process cleanup exposes a failed forced cleanup', async () => {
  let time = 0
  await assert.rejects(
    stopOwnedProcesses({
      listOwnedProcesses: async () => [{ pid: 30 }],
      terminateProcess: async () => undefined,
      timeoutMs: 1,
      pollMs: 1,
      now: () => time,
      delay: async (milliseconds) => {
        time += milliseconds
      },
    }),
    /cleanup failed/,
  )
})

test('toolchain cleanup preserves ownership order and still runs after a failure', async () => {
  const calls = []
  await assert.rejects(
    cleanupToolchain({
      stopClients: async () => calls.push('stop-clients'),
      closeLogHandle: async () => calls.push('close-log'),
      terminateAppium: async () => calls.push('terminate-appium'),
      waitAppium: async () => calls.push('wait-appium'),
      recoverAppium: async () => calls.push('recover-appium'),
      stopWda: async () => {
        calls.push('stop-wda')
        throw new Error('wda cleanup failed')
      },
      uninstallWda: async () => calls.push('uninstall-wda'),
      removeTools: async () => calls.push('remove-tools'),
    }),
    /cleanup failed/,
  )
  assert.deepEqual(calls, [
    'stop-clients',
    'close-log',
    'terminate-appium',
    'wait-appium',
    'recover-appium',
    'stop-wda',
    'uninstall-wda',
    'remove-tools',
  ])
})

test('process exit wait closes the listener registration race exactly once', async () => {
  const child = new EventEmitter()
  child.exitCode = null
  const originalOnce = child.once.bind(child)
  child.once = (event, listener) => {
    const result = originalOnce(event, listener)
    child.exitCode = 0
    return result
  }
  child.off = child.removeListener.bind(child)
  let timerCreated = 0
  let timerCleared = 0
  await waitForProcessExit(
    child,
    10,
    () => {
      timerCreated += 1
      return 1
    },
    () => {
      timerCleared += 1
    },
  )
  assert.equal(timerCreated, 1)
  assert.equal(timerCleared, 1)
  assert.equal(child.listenerCount('exit'), 0)
})

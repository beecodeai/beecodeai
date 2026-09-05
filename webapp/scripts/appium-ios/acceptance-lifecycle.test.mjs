import assert from 'node:assert/strict'
import test from 'node:test'
import {
  finalizeAcceptance,
  recoverTargetAfterFailure,
  signalOwnedProcess,
  terminateTargetApp,
} from './acceptance-lifecycle.mjs'

test('business success with cleanup failure publishes nothing and retains inputs', async () => {
  const calls = []
  await assert.rejects(
    finalizeAcceptance({
      businessError: undefined,
      recoverFailure: async () => calls.push('recover'),
      cleanup: async () => {
        calls.push('cleanup')
        throw new Error('cleanup failed')
      },
      deleteInputs: async () => calls.push('delete-inputs'),
      publishSuccess: async () => calls.push('publish'),
    }),
    /cleanup failed/,
  )
  assert.deepEqual(calls, ['cleanup'])
})

test('business success publishes and deletes inputs only after cleanup', async () => {
  const calls = []
  await finalizeAcceptance({
    businessError: undefined,
    recoverFailure: async () => calls.push('recover'),
    cleanup: async () => calls.push('cleanup'),
    deleteInputs: async () => calls.push('delete-inputs'),
    publishSuccess: async () => calls.push('publish'),
  })
  assert.deepEqual(calls, ['cleanup', 'delete-inputs', 'publish'])
})

test('credential field failure terminates the target without attempting logout', async () => {
  const calls = []
  await recoverTargetAfterFailure({
    stage: 'credentials-present',
    logout: async () => calls.push('logout'),
    terminate: async () => calls.push('terminate'),
  })
  assert.deepEqual(calls, ['terminate'])
})

test('submitted login failure attempts logout before terminating and exposes residual session', async () => {
  const calls = []
  await assert.rejects(
    recoverTargetAfterFailure({
      stage: 'login-submitted',
      logout: async () => {
        calls.push('logout')
        throw new Error('not reachable')
      },
      terminate: async () => calls.push('terminate'),
    }),
    /Target App recovery failed/,
  )
  assert.deepEqual(calls, ['logout', 'terminate'])
})

test('authenticated failure removes the visible session before terminating', async () => {
  const calls = []
  await recoverTargetAfterFailure({
    stage: 'authenticated',
    logout: async () => calls.push('logout'),
    terminate: async () => calls.push('terminate'),
  })
  assert.deepEqual(calls, ['logout', 'terminate'])
})

test('failed business flow recovers and cleans without success publication', async () => {
  const calls = []
  await assert.rejects(
    finalizeAcceptance({
      businessError: new Error('business failed'),
      recoverFailure: async () => calls.push('recover'),
      cleanup: async () => calls.push('cleanup'),
      deleteInputs: async () => calls.push('delete-inputs'),
      publishSuccess: async () => calls.push('publish'),
    }),
    /iOS acceptance failed/,
  )
  assert.deepEqual(calls, ['recover', 'cleanup'])
})

test('owned signal ignores only a naturally exited process', async () => {
  await assert.doesNotReject(
    signalOwnedProcess(
      () => {
        const error = new Error('gone')
        error.code = 'ESRCH'
        throw error
      },
      10,
      'SIGTERM',
    ),
  )
  await assert.rejects(
    signalOwnedProcess(
      () => {
        const error = new Error('denied')
        error.code = 'EPERM'
        throw error
      },
      11,
      'SIGTERM',
    ),
    /denied/,
  )
})

test('target termination ignores only an explicitly stopped App', async () => {
  await assert.doesNotReject(
    terminateTargetApp({
      execCommand: async () => {
        throw new Error('xcrun exited 3: Simulator device failed: found nothing to terminate')
      },
      udid: 'SIMULATOR-1',
      bundleId: 'com.example.app',
    }),
  )

  await assert.rejects(
    recoverTargetAfterFailure({
      stage: 'credentials-present',
      logout: async () => undefined,
      terminate: async () =>
        terminateTargetApp({
          execCommand: async () => {
            throw new Error('xcrun exited 1: Invalid device')
          },
          udid: 'SIMULATOR-1',
          bundleId: 'com.example.app',
        }),
    }),
    /Target App recovery failed/,
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { waitForNewDaemonGeneration } from '../verifier/scenarios/daemon-crash-and-resume.mjs'

function mismatch(expectedInstanceId, actualInstanceId) {
  const error = new Error('identity mismatch')
  error.code = 'InvalidDaemonResponse'
  error.data = {
    reason: 'endpoint_identity_mismatch',
    expectedInstanceId,
    actualInstanceId,
  }
  return error
}

test('waits through the exact old-to-new registration window', async () => {
  let calls = 0
  const context = {
    computerId: 7,
    client: {
      async computerStatus() {
        calls += 1
        if (calls === 1) throw mismatch('old', 'new')
        return { computerId: 7, instanceId: 'new' }
      },
    },
  }
  const result = await waitForNewDaemonGeneration(context, 'old', {
    waitFor: async (read) => (await read()) ?? (await read()),
  })
  assert.equal(result.instanceId, 'new')
})

test('marks a permanent exact registration window invalid', async () => {
  const context = {
    computerId: 7,
    client: {
      computerStatus: async () => {
        throw mismatch('old', 'new')
      },
    },
  }
  await assert.rejects(
    waitForNewDaemonGeneration(context, 'old', {
      waitFor: async (read) => {
        await read()
        throw new Error('new Daemon generation deadline exceeded')
      },
    }),
    (error) => error.acceptanceStatus === 'invalid',
  )
})

test('does not swallow a mismatch outside the exact terminated generation', async () => {
  const context = {
    computerId: 7,
    client: {
      computerStatus: async () => {
        throw mismatch('different-old', 'new')
      },
    },
  }
  await assert.rejects(
    waitForNewDaemonGeneration(context, 'old', {
      waitFor: async (read) => await read(),
    }),
    /identity mismatch/,
  )
})

test('does not retry a mismatch with an empty actual instance identity', async () => {
  const context = {
    computerId: 7,
    client: {
      computerStatus: async () => {
        throw mismatch('old', '')
      },
    },
  }
  await assert.rejects(
    waitForNewDaemonGeneration(context, 'old', {
      waitFor: async (read) => await read(),
    }),
    /identity mismatch/,
  )
})

test('rejects a successful status with an empty new instance identity', async () => {
  const context = {
    computerId: 7,
    client: {
      computerStatus: async () => ({ computerId: 7, instanceId: '' }),
    },
  }
  await assert.rejects(
    waitForNewDaemonGeneration(context, 'old', {
      waitFor: async (read) => await read(),
    }),
    (error) =>
      error.acceptanceStatus === 'invalid' && /invalid Computer identity/.test(error.message),
  )
})

test('keeps recovery offline when the registration window is no longer the final observation', async () => {
  let calls = 0
  const context = {
    computerId: 7,
    client: {
      async computerStatus() {
        calls += 1
        if (calls === 1) throw mismatch('old', 'new')
        const error = new Error('offline')
        error.code = 'ComputerOffline'
        throw error
      },
    },
  }
  await assert.rejects(
    waitForNewDaemonGeneration(context, 'old', {
      waitFor: async (read) => {
        await read()
        await read()
        throw new Error('new Daemon generation deadline exceeded')
      },
    }),
    (error) => error.acceptanceStatus === undefined,
  )
})

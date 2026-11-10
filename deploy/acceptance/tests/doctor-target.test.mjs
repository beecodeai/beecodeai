import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertFormalTargetComputer,
  createAuthenticatedClient,
  doctorCommand,
} from '../cli/commands.mjs'

const manifest = {
  computerId: 42,
  platform: 'macos',
  architecture: 'arm64',
  artifact: { buildId: '20260825000000-123456789abc' },
}

test('doctor binds a formal manifest to canonical Computer and Daemon facts', () => {
  assert.doesNotThrow(() =>
    assertFormalTargetComputer(manifest, {
      computer: { id: 42, platform: 'macos', arch: 'arm64' },
      health: { buildId: '20260825000000-123456789abc' },
      status: {
        computerId: 42,
        buildId: '20260825000000-123456789abc',
      },
    }),
  )
  assert.throws(
    () =>
      assertFormalTargetComputer(manifest, {
        computer: { id: 42, platform: 'linux', arch: 'arm64' },
        health: { buildId: '20260825000000-123456789abc' },
        status: {
          computerId: 42,
          buildId: '20260825000000-123456789abc',
        },
      }),
    /platform or architecture/,
  )
  assert.throws(
    () =>
      assertFormalTargetComputer(manifest, {
        computer: { id: 42, platform: 'macos', arch: 'arm64' },
        health: { buildId: '20260825000000-123456789abc' },
        status: { computerId: 42, buildId: '20260824000000-abcdef012345' },
      }),
    /Build ID/,
  )
  assert.throws(
    () =>
      assertFormalTargetComputer(manifest, {
        computer: { id: 42, platform: 'macos', arch: 'arm64' },
        health: { buildId: '20260824000000-abcdef012345' },
        status: {
          computerId: 42,
          buildId: '20260825000000-123456789abc',
        },
      }),
    /Server Build ID/,
  )
})

const doctorOptions = {
  envFile: '/controller/provider.env',
  humanEnvFile: '/controller/human.env',
  runtimeType: 'claude',
  manifestPath: '/controller/target.json',
}
const doctorManifest = {
  manifestType: 'formal-target',
  reportRoot: '/controller/reports',
  serverUrl: 'http://server.example',
  computerId: 42,
  platform: 'linux',
  architecture: 'x64',
  artifact: { buildId: '20260825000000-123456789abc' },
}
function doctorDeps(overrides = {}) {
  return {
    loadProvider: async () => {
      // Provider loading is outside these doctor-focused tests.
    },
    loadCredentials: async () => ({ account: 'human@example.test', password: 'password' }),
    readManifest: async () => doctorManifest,
    access: async () => {
      // The default fixture treats the manifest paths as readable.
    },
    waitForWs: async () => {
      // The default fixture treats the authenticated WebSocket as ready.
    },
    Client: class {
      constructor(options) {
        this.options = options
        this.token = options.token
      }
      login() {
        return Promise.resolve({ token: 'session-token' })
      }
      serverHealth() {
        return Promise.resolve({ buildId: doctorManifest.artifact.buildId })
      }
      computerStatus() {
        return Promise.resolve({ computerId: 42, buildId: doctorManifest.artifact.buildId })
      }
      computer() {
        return Promise.resolve({ id: 42, platform: 'linux', arch: 'x64' })
      }
      runtimeInfo() {
        return Promise.resolve({
          items: [{ type: 'claude', registered: true, availability: 'available' }],
        })
      }
    },
    ...overrides,
  }
}

test('doctor preflights report root, bundle, and WebSocket before target facts', async () => {
  const calls = []
  let wsArguments
  const result = await doctorCommand(
    doctorOptions,
    doctorDeps({
      access: async (path) => calls.push(path),
      waitForWs: async (...args) => {
        wsArguments = args
      },
    }),
  )
  assert.equal(calls.length, 3)
  assert.deepEqual(wsArguments, [
    'ws://server.example/api/ws/stream',
    'http://server.example',
    { token: 'session-token' },
  ])
  assert.deepEqual(result, {
    status: 'ready',
    mode: 'manifest',
    runtimeType: 'claude',
    computerId: 42,
  })
  assert.doesNotMatch(JSON.stringify(result), /session-token|password/u)
})

test('formal consumers login from the separate Human env input and keep token in memory', async () => {
  const constructions = []
  class Client {
    constructor(options) {
      this.token = options.token
      constructions.push(options)
    }
    login(credentials) {
      assert.deepEqual(credentials, { account: 'human@example.test', password: 'password' })
      return Promise.resolve({ token: 'session-token' })
    }
  }
  const client = await createAuthenticatedClient({
    serverUrl: 'http://server.example',
    humanEnvFile: '/controller/human.env',
    Client,
    loadCredentials: async (path) => {
      assert.equal(path, '/controller/human.env')
      return { account: 'human@example.test', password: 'password' }
    },
  })
  assert.equal(client.token, 'session-token')
  assert.deepEqual(constructions, [
    { serverUrl: 'http://server.example' },
    { serverUrl: 'http://server.example', token: 'session-token' },
  ])
})

test('doctor accepts a registered installable Runtime for the verify installation step', async () => {
  const result = await doctorCommand(
    { ...doctorOptions, runtimeType: 'deepseekharness' },
    doctorDeps({
      Client: class {
        login() { return Promise.resolve({ token: 'session-token' }) }
        serverHealth() { return Promise.resolve({ buildId: doctorManifest.artifact.buildId }) }
        computerStatus() { return Promise.resolve({ computerId: 42, buildId: doctorManifest.artifact.buildId }) }
        computer() { return Promise.resolve({ id: 42, platform: 'linux', arch: 'x64' }) }
        runtimeInfo() {
          return Promise.resolve({
            items: [
              {
                type: 'deepseekharness',
                registered: true,
                availability: 'unavailable',
                installable: true,
              },
            ],
          })
        }
      },
    }),
  )

  assert.equal(result.status, 'ready')
})

test('doctor rejects an installable Runtime whose adapter is not registered', async () => {
  await assert.rejects(
    doctorCommand(
      { ...doctorOptions, runtimeType: 'deepseekharness' },
      doctorDeps({
        Client: class {
          login() { return Promise.resolve({ token: 'session-token' }) }
          serverHealth() { return Promise.resolve({ buildId: doctorManifest.artifact.buildId }) }
          computerStatus() { return Promise.resolve({ computerId: 42, buildId: doctorManifest.artifact.buildId }) }
          computer() { return Promise.resolve({ id: 42, platform: 'linux', arch: 'x64' }) }
          runtimeInfo() {
            return Promise.resolve({
              items: [
                {
                  type: 'deepseekharness',
                  registered: false,
                  availability: 'unavailable',
                  installable: true,
                  unavailableReason: 'Runtime adapter failed to register',
                },
              ],
            })
          }
        },
      }),
    ),
    /Runtime adapter failed to register/,
  )
})

test('doctor fails fast when report root is not writable', async () => {
  await assert.rejects(
    doctorCommand(
      doctorOptions,
      doctorDeps({
        access: async () => {
          throw new Error('report denied')
        },
      }),
    ),
    /report denied/,
  )
})

test('doctor fails fast when bundle file is missing', async () => {
  let count = 0
  await assert.rejects(
    doctorCommand(
      doctorOptions,
      doctorDeps({
        access: async () => {
          if (++count === 2) throw new Error('bundle missing')
        },
      }),
    ),
    /bundle missing/,
  )
})

test('doctor fails fast when WebSocket is unavailable', async () => {
  await assert.rejects(
    doctorCommand(
      doctorOptions,
      doctorDeps({
        waitForWs: async () => {
          throw new Error('ws offline')
        },
      }),
    ),
    /ws offline/,
  )
})

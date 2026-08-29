import assert from 'node:assert/strict'
import test from 'node:test'
import { assertFormalTargetComputer, doctorCommand } from '../cli/commands.mjs'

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

const doctorOptions = { envFile: '/controller/provider.env', runtimeType: 'claude', manifestPath: '/controller/target.json' }
const doctorManifest = {
  manifestType: 'formal-target', reportRoot: '/controller/reports', serverUrl: 'http://server.example',
  computerId: 42, platform: 'linux', architecture: 'x64', artifact: { buildId: '20260825000000-123456789abc' },
}
function doctorDeps(overrides = {}) {
  return {
    loadProvider: async () => {},
    readManifest: async () => doctorManifest,
    access: async () => {},
    waitForWs: async () => {},
    Client: class { serverHealth() { return Promise.resolve({ buildId: doctorManifest.artifact.buildId }) }
      computerStatus() { return Promise.resolve({ computerId: 42, buildId: doctorManifest.artifact.buildId }) }
      computer() { return Promise.resolve({ id: 42, platform: 'linux', arch: 'x64' }) }
      runtimeInfo() { return Promise.resolve({ items: [{ type: 'claude', availability: 'available' }] }) } },
    ...overrides,
  }
}

test('doctor preflights report root, bundle, and WebSocket before target facts', async () => {
  const calls = []
  await assert.doesNotReject(() => doctorCommand(doctorOptions, doctorDeps({ access: async (path) => calls.push(path) })))
  assert.equal(calls.length, 3)
})

test('doctor fails fast when report root is not writable', async () => {
  await assert.rejects(doctorCommand(doctorOptions, doctorDeps({ access: async () => { throw new Error('report denied') } })), /report denied/)
})

test('doctor fails fast when bundle file is missing', async () => {
  let count = 0
  await assert.rejects(doctorCommand(doctorOptions, doctorDeps({ access: async () => { if (++count === 2) throw new Error('bundle missing') } })), /bundle missing/)
})

test('doctor fails fast when WebSocket is unavailable', async () => {
  await assert.rejects(doctorCommand(doctorOptions, doctorDeps({ waitForWs: async () => { throw new Error('ws offline') } })), /ws offline/)
})

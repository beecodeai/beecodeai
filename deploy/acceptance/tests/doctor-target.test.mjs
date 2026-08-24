import assert from 'node:assert/strict'
import test from 'node:test'
import { assertFormalTargetComputer } from '../cli/commands.mjs'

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

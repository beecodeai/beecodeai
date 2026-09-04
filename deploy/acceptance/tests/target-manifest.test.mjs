import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import {
  generateFormalTargetManifest,
  readVerificationManifest,
} from '../environment/target-manifest.mjs'

const root = resolve('tmp/runtime-test-target-manifest')
const path = resolve(root, 'target.json')

afterEach(() => rm(root, { recursive: true, force: true }))

function formalManifest() {
  return {
    schemaVersion: 1,
    manifestType: 'formal-target',
    targetId: 'macbook-macos-arm64',
    serverUrl: 'http://server.example.ts.net:9630',
    reportRoot: '/controller/reports/run-1000',
    fixtureRepoRoot: '/Users/tester/beecodeai-runtime-test/run-1000/repo',
    computerId: 42,
    platform: 'macos',
    architecture: 'arm64',
    artifact: {
      buildId: '20260825000000-123456789abc',
      gitSha: '123456789abcdef0123456789abcdef012345678',
      serverSha256: 'a'.repeat(64),
      daemonSha256: 'b'.repeat(64),
      verifierSha256: 'c'.repeat(64),
    },
  }
}

test('reads a formal tailnet target without requiring source or target-side Node', async () => {
  await mkdir(root, { recursive: true })
  const manifest = formalManifest()
  await writeFile(path, `${JSON.stringify(manifest)}\n`)
  assert.deepEqual(await readVerificationManifest(path), {
    ...manifest,
    target: {
      mode: 'formal-artifact',
      targetId: manifest.targetId,
      platform: manifest.platform,
      architecture: manifest.architecture,
      artifact: manifest.artifact,
    },
  })
})

test('fails closed when formal artifact identity is incomplete', async () => {
  await mkdir(root, { recursive: true })
  const manifest = formalManifest()
  delete manifest.artifact.verifierSha256
  await writeFile(path, `${JSON.stringify(manifest)}\n`)
  await assert.rejects(readVerificationManifest(path), /artifact/)
})

test('rejects non-canonical formal target platform values', async () => {
  await mkdir(root, { recursive: true })
  const manifest = formalManifest()
  manifest.platform = 'darwin'
  await writeFile(path, `${JSON.stringify(manifest)}\n`)
  await assert.rejects(readVerificationManifest(path), /platform must be/)
})

test('generates a formal target from dist artifact facts', async () => {
  const dist = resolve(root, 'dist')
  await mkdir(resolve(dist, 'acceptance'), { recursive: true })
  await mkdir(resolve(dist, 'daemon'), { recursive: true })
  await writeFile(
    resolve(dist, 'build-info.json'),
    JSON.stringify({ buildId: '20260825000000-123456789abc' }),
  )
  await writeFile(
    resolve(dist, 'acceptance/beecodeai-runtime-test.audit.json'),
    JSON.stringify({
      buildId: '20260825000000-123456789abc',
      gitSha: '123456789abcdef0123456789abcdef012345678',
      sha256: 'c'.repeat(64),
    }),
  )
  await writeFile(
    resolve(dist, 'daemon/manifest.json'),
    JSON.stringify({
      buildId: '20260825000000-123456789abc',
      gitSha: '123456789abcdef0123456789abcdef012345678',
      targets: [
        {
          target: 'macos-arm64',
          platform: 'macos',
          architecture: 'arm64',
          bundle: { sha256: 'b'.repeat(64) },
        },
      ],
    }),
  )
  await writeFile(
    resolve(dist, 'daemon/audit.json'),
    JSON.stringify({
      targets: [{ target: 'macos-arm64', platform: 'darwin', architecture: 'arm64' }],
    }),
  )
  await writeFile(resolve(dist, 'server.docker'), 'server-image')
  const manifest = await generateFormalTargetManifest({
    distRoot: dist,
    targetId: 'target-1',
    serverUrl: 'http://127.0.0.1:9630',
    reportRoot: resolve(root, 'reports'),
    fixtureRepoRoot: resolve(root, 'fixture'),
    computerId: 7,
    platform: 'macos',
    architecture: 'arm64',
  })
  assert.equal(manifest.artifact.verifierSha256, 'c'.repeat(64))
  assert.equal(manifest.artifact.daemonSha256, 'b'.repeat(64))
  assert.equal(manifest.artifact.serverSha256.length, 64)
})

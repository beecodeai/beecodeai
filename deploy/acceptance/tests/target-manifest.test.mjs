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

test('rejects a Human Session token in a formal manifest', async () => {
  await mkdir(root, { recursive: true })
  await writeFile(path, `${JSON.stringify({ ...formalManifest(), humanToken: 'secret' })}\n`)
  await assert.rejects(readVerificationManifest(path), /must not contain a Human Session token/)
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
  const buildId = '20260825000000-123456789abc'
  const serverArtifactsDir = resolve(dist, 'server-artifacts', buildId)
  await mkdir(resolve(dist, 'acceptance'), { recursive: true })
  await mkdir(serverArtifactsDir, { recursive: true })
  for (const arch of ['amd64', 'arm64']) {
    await mkdir(resolve(dist, 'release', `beecodeai-${buildId}`, 'images', arch), {
      recursive: true,
    })
    await writeFile(
      resolve(dist, 'release', `beecodeai-${buildId}`, 'images', arch, 'beecodeai-server.docker'),
      'server-image-' + arch,
    )
  }
  await writeFile(
    resolve(dist, 'build-info.json'),
    JSON.stringify({ buildId }),
  )
  await writeFile(
    resolve(dist, 'acceptance/beecodeai-runtime-test.audit.json'),
    JSON.stringify({
      buildId,
      gitSha: '123456789abcdef0123456789abcdef012345678',
      sha256: 'c'.repeat(64),
    }),
  )
  await writeFile(
    resolve(serverArtifactsDir, 'metadata.json'),
    JSON.stringify({
      schemaVersion: 2,
      buildId,
      gitSha: '123456789abcdef0123456789abcdef012345678',
      createdAt: 1789000000000,
      files: [
        {
          kind: 'daemon',
          platform: 'macos',
          arch: 'arm64',
          file: 'beecodeai-macos-arm64',
          format: 'raw',
          sha256: 'b'.repeat(64),
          size: 1,
        },
        {
          kind: 'daemon',
          platform: 'windows',
          arch: 'x64',
          file: 'beecodeai-windows-x64.exe',
          format: 'raw',
          sha256: 'd'.repeat(64),
          size: 1,
        },
        {
          kind: 'setup',
          platform: 'windows',
          arch: 'x64',
          file: 'beecodeai-setup-windows-x64.exe',
          displayName: '艺爪编程安装程序-20260825000000-123456789abc.exe',
          format: 'exe',
          sha256: 'e'.repeat(64),
          size: 1,
        },
      ],
    }),
  )
  const manifest = await generateFormalTargetManifest({
    distRoot: dist,
    serverArtifactsDir,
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

  const windowsFixtureRepoRoot = 'C:/Users/tester/beecodeai-runtime-test/repo'
  const windowsManifest = await generateFormalTargetManifest({
    distRoot: dist,
    serverArtifactsDir,
    targetId: 'windows-target',
    serverUrl: 'http://127.0.0.1:9630',
    reportRoot: resolve(root, 'windows-reports'),
    fixtureRepoRoot: windowsFixtureRepoRoot,
    computerId: 8,
    platform: 'windows',
    architecture: 'x64',
  })
  assert.equal(windowsManifest.fixtureRepoRoot, windowsFixtureRepoRoot)
  assert.equal(windowsManifest.artifact.daemonSha256, 'd'.repeat(64))

  const homeRelativeFixtureRepoRoot = '~/beecodeai-runtime-test/repo'
  const homeRelativeManifest = await generateFormalTargetManifest({
    distRoot: dist,
    serverArtifactsDir,
    targetId: 'home-relative-target',
    serverUrl: 'http://127.0.0.1:9630',
    reportRoot: resolve(root, 'home-relative-reports'),
    fixtureRepoRoot: homeRelativeFixtureRepoRoot,
    computerId: 9,
    platform: 'windows',
    architecture: 'x64',
  })
  assert.equal(homeRelativeManifest.fixtureRepoRoot, homeRelativeFixtureRepoRoot)
})

test('requires only the controller-owned report root to be absolute', async () => {
  await assert.rejects(
    generateFormalTargetManifest({
      reportRoot: 'relative/reports',
      fixtureRepoRoot: '~/beecodeai-runtime-test/repo',
    }),
    /reportRoot must be an absolute controller path/,
  )
  await assert.rejects(
    generateFormalTargetManifest({
      reportRoot: resolve(root, 'reports'),
      fixtureRepoRoot: '',
    }),
    /fixtureRepoRoot is required/,
  )
})

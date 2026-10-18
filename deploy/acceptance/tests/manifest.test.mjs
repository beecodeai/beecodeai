import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { readEnvironmentManifest, writeEnvironmentManifest } from '../environment/manifest.mjs'

const root = resolve('tmp/runtime-test-manifest')
const manifestPath = resolve(root, 'environment.json')

afterEach(() => rm(root, { recursive: true, force: true }))

function validManifest() {
  return {
    schemaVersion: 1,
    environmentId: 'runtime-test-1234',
    environmentRoot: resolve('tmp/runtime-test/environments/runtime-test-1234'),
    reportRoot: resolve('tmp/runtime-test/reports/runtime-test-1234'),
    fixtureRepoRoot: resolve('tmp/runtime-test/environments/runtime-test-1234/fixture-repo'),
    serverUrl: 'http://127.0.0.1:41001',
    daemonUrl: 'http://127.0.0.1:41002',
    webappUrl: 'http://127.0.0.1:41003',
    computerId: 7,
    databaseName: 'beecodeai_test_r1234',
    runnerPid: 100,
    processIds: { server: 101, daemon: 102, webapp: 103 },
  }
}

test('atomically writes and reads a versioned environment manifest', async () => {
  const manifest = validManifest()
  await writeEnvironmentManifest(manifestPath, manifest)

  assert.deepEqual(await readEnvironmentManifest(manifestPath), manifest)
  const contents = await readFile(manifestPath, 'utf8')
  assert.equal(contents.endsWith('\n'), true)
  assert.equal(contents.includes('humanToken'), false)
  assert.equal(contents.includes('password'), false)
  assert.rejects(readFile(`${manifestPath}.tmp`, 'utf8'), /ENOENT/)
})

test('rejects unknown schema versions and non-loopback local URLs', async () => {
  await mkdir(root, { recursive: true })
  await writeFile(manifestPath, `${JSON.stringify({ ...validManifest(), schemaVersion: 2 })}\n`)
  await assert.rejects(readEnvironmentManifest(manifestPath), /schemaVersion/)

  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...validManifest(), daemonUrl: 'http://192.0.2.10:41001' })}\n`,
  )
  await assert.rejects(readEnvironmentManifest(manifestPath), /loopback/)

  const { fixtureRepoRoot: _fixtureRepoRoot, ...missingFixture } = validManifest()
  await writeFile(manifestPath, `${JSON.stringify(missingFixture)}\n`)
  await assert.rejects(readEnvironmentManifest(manifestPath), /fixtureRepoRoot/)

  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...validManifest(), runnerPid: -1 })}\n`,
  )
  await assert.rejects(readEnvironmentManifest(manifestPath), /runnerPid/)
})

test('rejects a persisted Human Session token', async () => {
  await mkdir(root, { recursive: true })
  await writeFile(
    manifestPath,
    `${JSON.stringify({ ...validManifest(), humanToken: 'secret' })}\n`,
  )
  await assert.rejects(readEnvironmentManifest(manifestPath), /must not contain a Human Session token/)
})

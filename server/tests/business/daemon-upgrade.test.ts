import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const INSTALLED = '20260917000001-aaaaaaaaaaaa'
const TARGET = '20260917000002-bbbbbbbbbbbb'
const MISSING = '20260917000003-cccccccccccc'
const SHA256 = 'a'.repeat(64)
const COMPUTER_TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const COMPUTER_TOKEN_2 = '2.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

let root: string
let artifacts: string
let db: ServerDatabase
let target: OpenTestDatabase
let api: Server
let base: string
let humanToken: string

type ComputerState = {
  daemonTargetBuildId: string | null
  daemonInstalledBuildId: string | null
  daemonSyncStatus: string | null
  daemonLastError: string | null
  daemonLastSyncAt: string | null
}

function writeMetadata(buildId: string): void {
  const dir = join(artifacts, buildId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'metadata.json'),
    JSON.stringify({
      schemaVersion: 2,
      buildId,
      gitSha: 'f'.repeat(40),
      createdAt: 1,
      files: [
        {
          kind: 'daemon',
          platform: 'linux',
          arch: 'x64',
          file: 'beecodeai-linux-x64',
          format: 'raw',
          sha256: SHA256,
          size: 1,
          storedFile: 'beecodeai-linux-x64',
          storedSize: 1,
          storedSha256: SHA256,
        },
      ],
    }),
  )
}

async function rpcHuman(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function rpcComputer(method: string, params: unknown, token = COMPUTER_TOKEN) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Computer ${token}` },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function computerState(id = 1): Promise<ComputerState> {
  const rows = await target.query<ComputerState>(
    'SELECT "daemonTargetBuildId", "daemonInstalledBuildId", "daemonSyncStatus", "daemonLastError", "daemonLastSyncAt"::text AS "daemonLastSyncAt" FROM "computers" WHERE id=$1',
    [id],
  )
  const row = rows[0]
  if (!row) throw new Error('missing computer row')
  return row
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'daemon-upgrade-'))
  artifacts = join(root, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = artifacts
  target = await openTestDatabase('daemon_upgrade')
  db = target.database
  humanToken = await seedHumanSession(db, 'daemon-upgrade')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","platform","arch","tokenHash","createdAt","updatedAt") VALUES (1,1,'C1','linux','x64',$1,1,1),(2,1,'C2','linux','x64',$2,1,1)`,
    [computerTokenHash(COMPUTER_TOKEN), computerTokenHash(COMPUTER_TOKEN_2)],
  )
  await encryptSeededSecrets(target.database.orm)
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    internalUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('api address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_DIR
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

it('stores lastSyncAt on a regular sync and does not fabricate a sync status', async () => {
  const result = await rpcComputer('daemon/desktop/sync', { installedBuildId: null, status: 'ok' })
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({ action: 'none' })

  const state = await computerState()
  expect(state.daemonInstalledBuildId).toBeNull()
  expect(state.daemonSyncStatus).toBeNull()
  expect(state.daemonLastError).toBeNull()
  expect(state.daemonLastSyncAt).not.toBeNull()
})

it('stores a changed installed build reported by the host', async () => {
  writeMetadata(TARGET)
  await target.client.query(`UPDATE "computers" SET "daemonInstalledBuildId"=$1 WHERE id=1`, [
    INSTALLED,
  ])
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: TARGET,
    status: 'ok',
  })
  expect(result.body).toEqual({ action: 'none' })
  const state = await computerState()
  expect(state.daemonInstalledBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBeNull()
})

it('returns the install plan and marks installing when a target is pending', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2 WHERE id=1`,
    [INSTALLED, TARGET],
  )
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: INSTALLED,
    status: 'ok',
  })
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({
    action: 'install',
    buildId: TARGET,
    path: `/dl/${TARGET}/beecodeai-linux-x64`,
    sha256: SHA256,
  })
  const state = await computerState()
  expect(state.daemonInstalledBuildId).toBe(INSTALLED)
  expect(state.daemonTargetBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBe('installing')
  expect(state.daemonLastError).toBeNull()
})

it('clears the target and records lastError when the host reports failed', async () => {
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"='installing' WHERE id=1`,
    [INSTALLED, TARGET],
  )
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: INSTALLED,
    status: 'failed',
    lastError: 'upgrade failed',
  })
  expect(result.body).toEqual({ action: 'none' })
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBeNull()
  expect(state.daemonSyncStatus).toBe('failed')
  expect(state.daemonLastError).toBe('upgrade failed')
  expect(state.daemonInstalledBuildId).toBe(INSTALLED)
})

it('completes the upgrade when the reported installed build equals the target', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonTargetBuildId"=$1, "daemonInstalledBuildId"=$2, "daemonSyncStatus"='installing', "daemonLastError"='old failure' WHERE id=1`,
    [TARGET, INSTALLED],
  )
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: TARGET,
    status: 'ok',
  })
  expect(result.body).toEqual({ action: 'none' })
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBeNull()
  expect(state.daemonInstalledBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBe('ok')
  expect(state.daemonLastError).toBeNull()
})

it('clears a stale failure when the requested build is already installed', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=NULL, "daemonSyncStatus"='failed', "daemonLastError"='boom' WHERE id=1`,
    [TARGET],
  )
  const result = await rpcHuman('computer/upgradeDaemon', { id: 1, buildId: TARGET })
  expect(result.response.status).toBe(409)
  expect(result.body.code).toBe('AlreadyUpToDate')
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBeNull()
  expect(state.daemonSyncStatus).toBe('ok')
  expect(state.daemonLastError).toBeNull()
})

it('does not clear a pending target when the requested build is already installed', async () => {
  writeMetadata(INSTALLED)
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"='installing' WHERE id=1`,
    [INSTALLED, TARGET],
  )
  const result = await rpcHuman('computer/upgradeDaemon', { id: 1, buildId: INSTALLED })
  expect(result.response.status).toBe(409)
  expect(result.body.code).toBe('AlreadyUpToDate')
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBe('installing')
})

it('keeps an existing failure visible on a regular sync without a pending target', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonSyncStatus"='failed', "daemonLastError"='keep me' WHERE id=1`,
    [INSTALLED],
  )
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: TARGET,
    status: 'ok',
  })
  expect(result.body).toEqual({ action: 'none' })
  const state = await computerState()
  expect(state.daemonInstalledBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBe('failed')
  expect(state.daemonLastError).toBe('keep me')
})

it('clears the target and fails when the target artifact is missing', async () => {
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"='installing' WHERE id=1`,
    [INSTALLED, MISSING],
  )
  const result = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: INSTALLED,
    status: 'ok',
  })
  expect(result.body).toEqual({ action: 'none' })
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBeNull()
  expect(state.daemonSyncStatus).toBe('failed')
  expect(state.daemonLastError).toBe('Daemon artifact is missing for the target build')
})

it('rejects upgradeDaemon with the contract error codes', async () => {
  writeMetadata(TARGET)
  expect((await rpcHuman('computer/upgradeDaemon', { id: 999 })).body.code).toBe('ComputerNotFound')
  expect((await rpcHuman('computer/upgradeDaemon', { id: 2 })).body.code).toBe(
    'ComputerNeverInstalled',
  )

  await target.client.query(`UPDATE "computers" SET "daemonInstalledBuildId"=$1 WHERE id=1`, [
    INSTALLED,
  ])
  const missing = await rpcHuman('computer/upgradeDaemon', { id: 1, buildId: MISSING })
  expect(missing.response.status).toBe(409)
  expect(missing.body.code).toBe('DaemonArtifactMissing')

  const upToDate = await rpcHuman('computer/upgradeDaemon', { id: 1, buildId: INSTALLED })
  expect(upToDate.response.status).toBe(409)
  expect(upToDate.body.code).toBe('AlreadyUpToDate')
})

it('reports Missing when the artifacts directory has no builds', async () => {
  await target.client.query(`UPDATE "computers" SET "daemonInstalledBuildId"=$1 WHERE id=1`, [
    INSTALLED,
  ])
  const result = await rpcHuman('computer/upgradeDaemon', { id: 1 })
  expect(result.response.status).toBe(409)
  expect(result.body.code).toBe('DaemonArtifactMissing')
})

it('arms the upgrade target and clears lastError', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonSyncStatus"='failed', "daemonLastError"='old failure' WHERE id=1`,
    [INSTALLED],
  )
  const result = await rpcHuman('computer/upgradeDaemon', { id: 1 })
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({ accepted: true, buildId: TARGET })
  const state = await computerState()
  expect(state.daemonTargetBuildId).toBe(TARGET)
  expect(state.daemonSyncStatus).toBe('installing')
  expect(state.daemonLastError).toBeNull()
})

it('returns offline status with persisted upgrade state instead of ComputerOffline', async () => {
  writeMetadata(INSTALLED)
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonSyncStatus"='failed', "daemonLastError"='boom', "daemonLastSyncAt"=123 WHERE id=1`,
    [INSTALLED],
  )
  const result = await rpcHuman('computer/status', { id: 1 })
  expect(result.response.status).toBe(200)
  expect(result.body).toEqual({
    ok: true,
    computerId: 1,
    online: false,
    installedBuildId: INSTALLED,
    latestBuildId: TARGET,
    versions: [TARGET, INSTALLED],
    upToDate: false,
    platform: 'linux',
    arch: 'x64',
    syncStatus: 'failed',
    lastError: 'boom',
    lastSyncAt: 123,
  })
  expect(result.body).not.toHaveProperty('instanceId')
  expect(result.body).not.toHaveProperty('buildId')
})

it('marks upToDate when the installed build equals the latest build', async () => {
  writeMetadata(TARGET)
  await target.client.query(`UPDATE "computers" SET "daemonInstalledBuildId"=$1 WHERE id=1`, [
    TARGET,
  ])
  const result = await rpcHuman('computer/status', { id: 1 })
  expect(result.body).toMatchObject({
    upToDate: true,
    installedBuildId: TARGET,
    latestBuildId: TARGET,
  })
})

it('rejects status for a missing computer', async () => {
  const result = await rpcHuman('computer/status', { id: 999 })
  expect(result.response.status).toBe(404)
  expect(result.body.code).toBe('ComputerNotFound')
})

it('exposes daemon version fields on computer/list and computer/get', async () => {
  writeMetadata(TARGET)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonSyncStatus"='installing' WHERE id=1`,
    [INSTALLED],
  )
  const list = await rpcHuman('computer/list', {})
  const listItem = (list.body.items as Array<Record<string, unknown>>).find((item) => item.id === 1)
  expect(listItem).toMatchObject({
    daemonInstalledBuildId: INSTALLED,
    daemonSyncStatus: 'installing',
    daemonLatestBuildId: TARGET,
  })
  const get = await rpcHuman('computer/get', { id: 1 })
  expect(get.body).toMatchObject({
    daemonInstalledBuildId: INSTALLED,
    daemonSyncStatus: 'installing',
    daemonLatestBuildId: TARGET,
  })
})

it('requires Computer auth for desktop/sync and ignores unknown params', async () => {
  const human = await rpcHuman('daemon/desktop/sync', { installedBuildId: null, status: 'ok' })
  expect(human.response.status).toBe(401)
  expect(human.body.code).toBe('CredentialAudienceMismatch')

  const invalidStatus = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: null,
    status: 'nope',
  })
  expect(invalidStatus.response.status).toBe(400)
  expect(invalidStatus.body.code).toBe('InvalidParams')

  const extra = await rpcComputer('daemon/desktop/sync', {
    installedBuildId: null,
    status: 'ok',
    unexpected: true,
  })
  expect(extra.response.status).toBe(200)
  expect(extra.body).toEqual({ action: 'none' })

  const badToken = await rpcComputer(
    'daemon/desktop/sync',
    { installedBuildId: null, status: 'ok' },
    '9.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  )
  expect(badToken.response.status).toBe(401)
  expect(badToken.body.code).toBe('ComputerTokenInvalid')
})

it('ignores artifact directories with invalid or mismatched metadata', async () => {
  writeMetadata(TARGET)
  mkdirSync(join(artifacts, 'not-a-build-id'), { recursive: true })
  writeFileSync(join(artifacts, 'not-a-build-id', 'metadata.json'), '{}')
  mkdirSync(join(artifacts, INSTALLED), { recursive: true })
  writeFileSync(
    join(artifacts, INSTALLED, 'metadata.json'),
    JSON.stringify({
      schemaVersion: 2,
      buildId: MISSING,
      gitSha: 'f'.repeat(40),
      createdAt: 1,
      files: [],
    }),
  )
  mkdirSync(join(artifacts, MISSING), { recursive: true })
  writeFileSync(join(artifacts, MISSING, 'metadata.json'), '{')

  const result = await rpcHuman('computer/status', { id: 1 })
  expect(result.body.versions).toEqual([TARGET])
  expect(result.body.latestBuildId).toBe(TARGET)
})

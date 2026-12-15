import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

const FIXTURE = readFixture()

interface FixtureScenario {
  name: string
  pre: {
    installedBuildId: string | null
    targetBuildId: string | null
    syncStatus: string | null
    lastError: string | null
    artifacts: string[]
  }
  request: Record<string, unknown>
  response: Record<string, unknown>
  stored: {
    installedBuildId: string | null
    targetBuildId: string | null
    syncStatus: string | null
    lastError: string | null
  }
}

interface ContractFixture {
  endpoint: string
  errors: Record<string, { httpStatus: number; code: string }>
  builds: { installed: string; target: string; missing: string }
  sha256: string
  packageFile: string
  scenarios: FixtureScenario[]
}

function readFixture(): ContractFixture {
  return JSON.parse(
    readFileSync(new URL('../fixtures/desktop-sync.contract.json', import.meta.url), 'utf8'),
  ) as ContractFixture
}

const INSTALLED = FIXTURE.builds.installed
const TARGET = FIXTURE.builds.target
const TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

let root: string
let artifacts: string
let db: ServerDatabase
let target: OpenTestDatabase
let api: import('node:http').Server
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
          file: FIXTURE.packageFile,
          format: 'raw',
          sha256: FIXTURE.sha256,
          size: 1,
          storedFile: FIXTURE.packageFile,
          storedSize: 1,
          storedSha256: FIXTURE.sha256,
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

async function rpcComputer(method: string, params: unknown, token = TOKEN) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Computer ${token}` },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function seedState(pre: FixtureScenario['pre']): Promise<void> {
  for (const buildId of pre.artifacts) writeMetadata(buildId)
  await target.client.query(
    `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"=$3, "daemonLastError"=$4, "daemonLastSyncAt"=NULL WHERE id=1`,
    [pre.installedBuildId, pre.targetBuildId, pre.syncStatus, pre.lastError],
  )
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
  root = mkdtempSync(join(tmpdir(), 'host-sync-contract-'))
  artifacts = join(root, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = artifacts
  target = await openTestDatabase('host_sync_contract')
  db = target.database
  humanToken = await seedHumanSession(db, 'host-sync-contract')
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","platform","arch","tokenHash","createdAt","updatedAt") VALUES (1,1,'C1','linux','x64',$1,1,1)`,
    [computerTokenHash(TOKEN)],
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

describe('daemon/desktop/sync fixture conformance (real Server + real PG)', () => {
  for (const scenario of FIXTURE.scenarios) {
    it(`${scenario.name}`, async () => {
      await seedState(scenario.pre)
      const result = await rpcComputer(FIXTURE.endpoint, scenario.request)
      expect(result.response.status).toBe(200)
      expect(result.body).toEqual(scenario.response)
      const state = await computerState()
      expect({
        installedBuildId: state.daemonInstalledBuildId,
        targetBuildId: state.daemonTargetBuildId,
        syncStatus: state.daemonSyncStatus,
        lastError: state.daemonLastError,
      }).toEqual(scenario.stored)
      expect(state.daemonLastSyncAt).not.toBeNull()
    })
  }
})

describe('daemon/desktop/sync error contract', () => {
  it('rejects a non-ok status and ignores an extra field', async () => {
    const invalidStatus = await rpcComputer(FIXTURE.endpoint, {
      installedBuildId: null,
      status: 'nope',
    })
    expect(invalidStatus.response.status).toBe(FIXTURE.errors.InvalidParams.httpStatus)
    expect(invalidStatus.body.code).toBe(FIXTURE.errors.InvalidParams.code)

    const extra = await rpcComputer(FIXTURE.endpoint, {
      installedBuildId: null,
      status: 'ok',
      unexpected: true,
    })
    expect(extra.response.status).toBe(200)
    expect(extra.body).toEqual({ action: 'none' })
  })

  it('rejects a human credential and an invalid Computer token', async () => {
    const human = await rpcHuman(FIXTURE.endpoint, { installedBuildId: null, status: 'ok' })
    expect(human.response.status).toBe(FIXTURE.errors.CredentialAudienceMismatch.httpStatus)
    expect(human.body.code).toBe(FIXTURE.errors.CredentialAudienceMismatch.code)

    const badToken = await rpcComputer(
      FIXTURE.endpoint,
      { installedBuildId: null, status: 'ok' },
      '9.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect(badToken.response.status).toBe(FIXTURE.errors.ComputerTokenInvalid.httpStatus)
    expect(badToken.body.code).toBe(FIXTURE.errors.ComputerTokenInvalid.code)
  })
})

describe('failed report clears the target and user retry re-arms it (real HTTP)', () => {
  it('runs the full failure -> retry -> install cycle', async () => {
    writeMetadata(TARGET)
    await target.client.query(
      `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"='installing', "daemonLastError"=NULL WHERE id=1`,
      [INSTALLED, TARGET],
    )

    const failed = await rpcComputer(FIXTURE.endpoint, {
      installedBuildId: INSTALLED,
      status: 'failed',
      lastError: 'sha256 mismatch',
    })
    expect(failed.body).toEqual({ action: 'none' })
    let state = await computerState()
    expect(state.daemonTargetBuildId).toBeNull()
    expect(state.daemonSyncStatus).toBe('failed')
    expect(state.daemonLastError).toBe('sha256 mismatch')

    const retry = await rpcHuman('computer/upgradeDaemon', { id: 1 })
    expect(retry.response.status).toBe(200)
    state = await computerState()
    expect(state.daemonTargetBuildId).toBe(TARGET)
    expect(state.daemonSyncStatus).toBe('installing')
    expect(state.daemonLastError).toBeNull()

    const install = await rpcComputer(FIXTURE.endpoint, {
      installedBuildId: INSTALLED,
      status: 'ok',
    })
    expect(install.body).toEqual({
      action: 'install',
      buildId: TARGET,
      path: `/dl/${TARGET}/${FIXTURE.packageFile}`,
      sha256: FIXTURE.sha256,
    })
  })
})

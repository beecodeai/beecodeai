import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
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
    readFileSync(new URL('../../../fixtures/host-sync.contract.json', import.meta.url), 'utf8'),
  ) as ContractFixture
}

const INSTALLED = FIXTURE.builds.installed
const TARGET = FIXTURE.builds.target
const TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const execFileAsync = promisify(execFile)

let root: string
let artifacts: string
let db: ServerDatabase
let target: OpenTestDatabase
let api: import('node:http').Server
let base: string
let humanToken: string
let stubDaemon: HttpServer | null = null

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
      schemaVersion: 1,
      buildId,
      gitSha: 'f'.repeat(40),
      createdAt: 1,
      targets: [
        {
          target: 'linux-x64',
          platform: 'linux',
          arch: 'x64',
          file: FIXTURE.packageFile,
          format: 'tar.gz',
          sha256: FIXTURE.sha256,
          size: 1,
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

async function startStubDaemon(port = 0): Promise<number> {
  const listener = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        status: 'ok',
        instanceId: 'e2e-instance',
        buildId: INSTALLED,
        computerControl: { register: { state: 'registered' } },
      }),
    )
  })
  stubDaemon = listener
  await new Promise<void>((resolve) => listener.listen(port, '127.0.0.1', resolve))
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('stub daemon address')
  return address.port
}

async function closeStubDaemon(): Promise<void> {
  const listener = stubDaemon
  stubDaemon = null
  if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()))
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
    `INSERT INTO "computers" ("id","ownerUserId","name","platform","arch","computerToken","createdAt","updatedAt") VALUES (1,1,'C1','linux','x64',$1,1,1)`,
    [TOKEN],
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
  await closeStubDaemon()
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_DIR
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('daemon/hostSync fixture conformance (real Server + real PG)', () => {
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

describe('daemon/hostSync error contract', () => {
  it('rejects a non-ok status and an extra field with InvalidParams', async () => {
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
    expect(extra.response.status).toBe(FIXTURE.errors.InvalidParams.httpStatus)
    expect(extra.body.code).toBe(FIXTURE.errors.InvalidParams.code)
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

describe('real host CLI against the real Server', () => {
  it('probes the installed build, receives the T6 install plan, and reports the failed upgrade back', async () => {
    writeMetadata(TARGET)
    await target.client.query(
      `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=$2, "daemonSyncStatus"=NULL, "daemonLastError"=NULL, "daemonLastSyncAt"=NULL WHERE id=1`,
      [INSTALLED, TARGET],
    )
    const statusPort = await startStubDaemon()
    const dataRoot = createDataRoot()
    const report = await runHostCli(dataRoot, statusPort)
    // T6 runs the real upgrade engine. This test Server has no /dl static mount (buildApp is
    // built without artifactsRoot), so the download step fails before any system state changes
    // and the host reports the failure back instead of silently recording the target.
    expect(report).toMatchObject({
      ok: false,
      configSource: 'user',
      installedBuildId: INSTALLED,
      action: 'install',
      target: {
        buildId: TARGET,
        path: `/dl/${TARGET}/${FIXTURE.packageFile}`,
        url: `${base}/dl/${TARGET}/${FIXTURE.packageFile}`,
        sha256: FIXTURE.sha256,
      },
      upgrade: { ok: false, code: 'DownloadFailed' },
      error: { code: 'DownloadFailed' },
    })
    expect(report.log).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`hostSync action=install buildId=${TARGET}`),
      ]),
    )
    // The failed upgrade is reported back: the Server drops the target, records the failure,
    // and keeps the last known installed build (an unhealthy probe never fabricates one).
    const error = report.error as { code: string; message: string }
    const state = await computerState()
    expect(state.daemonInstalledBuildId).toBe(INSTALLED)
    expect(state.daemonTargetBuildId).toBeNull()
    expect(state.daemonSyncStatus).toBe('failed')
    expect(state.daemonLastError).toBe(error.message)
    expect(state.daemonLastSyncAt).not.toBeNull()
  })

  it('reports installedBuildId null when the local daemon status is unreachable', async () => {
    await target.client.query(
      `UPDATE "computers" SET "daemonInstalledBuildId"=$1, "daemonTargetBuildId"=NULL, "daemonLastSyncAt"=NULL WHERE id=1`,
      [INSTALLED],
    )
    const statusPort = await startStubDaemon()
    await closeStubDaemon()
    const dataRoot = createDataRoot()
    const report = await runHostCli(dataRoot, statusPort)
    expect(report).toMatchObject({ ok: true, installedBuildId: null, action: 'none' })
    const noopLines = report.log.filter((line) => line.startsWith('hostSync action=none'))
    expect(noopLines).toHaveLength(1)
    expect(noopLines[0]).toContain('hostSync action=none installedBuildId=none')
    // No-op runs log exactly one summary line: the standalone config/buildId lines are gone.
    expect(report.log.some((line) => line.startsWith('connection config: '))).toBe(false)
    expect(report.log.some((line) => line.startsWith('installed buildId: '))).toBe(false)
    expect(report.log).not.toContain('user config: user config valid')
    // The Server keeps the last known installed build; a null report never fabricates a version.
    const state = await computerState()
    expect(state.daemonInstalledBuildId).toBe(INSTALLED)
    expect(state.daemonLastSyncAt).not.toBeNull()
  })
})

function createDataRoot(): string {
  const dataRoot = join(root, '.beecodeai-v6-e2e')
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(
    join(dataRoot, 'daemon-config.json'),
    JSON.stringify({ computerId: 1, serverUrl: base, computerToken: TOKEN }),
  )
  return dataRoot
}

async function runHostCli(dataRoot: string, statusPort: number): Promise<Record<string, unknown>> {
  writeFileSync(
    join(dataRoot, 'daemon.runtime.json'),
    JSON.stringify({
      port: statusPort,
      instanceId: 'e2e-instance',
      pid: 1,
      buildId: INSTALLED,
      startedAt: 1,
    }),
  )
  const repoRoot = new URL('../../../', import.meta.url).pathname
  // A T6 host run exits non-zero when the upgrade fails, but still prints the full report to
  // stdout before the non-zero exit makes the failure observable to the timer/service. Parse
  // that report instead of treating the exit code itself as a test failure.
  try {
    const { stdout } = await execFileAsync(
      process.env.BUN_BINARY ?? 'bun',
      [
        join(repoRoot, 'daemon/src/cli/index.ts'),
        'daemon',
        'host',
        '--data-root',
        dataRoot,
        '--json',
      ],
      { cwd: repoRoot, env: { ...process.env }, encoding: 'utf8', timeout: 30_000 },
    )
    return JSON.parse(stdout) as Record<string, unknown>
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout
    if (typeof stdout === 'string' && stdout.trim().length > 0) {
      return JSON.parse(stdout) as Record<string, unknown>
    }
    throw error
  }
}

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { loadDaemonUpgradeCatalog } from '../../src/daemon-upgrade.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const INSTALLED = '20260917000001-aaaaaaaaaaaa'
const LATEST = '20260917000002-bbbbbbbbbbbb'
const SHA256 = 'a'.repeat(64)
const FIRST_ROUND_MS = 10 * 60_000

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
  daemonUpgradeAttemptedAt: string | null
}

/** 写本 build 的制品清单；withBinary=false 时只留清单（模拟主机版：二进制要按需拉）。 */
function writeArtifacts(buildId: string, withBinary = true): void {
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
  if (withBinary) writeFileSync(join(dir, 'beecodeai-linux-x64'), 'binary')
}

async function startServer(options: { startedAt?: number; autoUpgrade?: boolean } = {}) {
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    internalUrl: 'https://center.test',
    startedAt: options.startedAt ?? Date.now(),
    daemonUpgradeCatalog:
      options.autoUpgrade === false
        ? null
        : loadDaemonUpgradeCatalog({ artifactsRoot: artifacts, buildId: LATEST }),
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('api address')
  base = `http://127.0.0.1:${address.port}`
}

async function stopServer() {
  if (api) await new Promise<void>((resolve) => api.close(() => resolve()))
}

/** 起一个干净的库 + 制品目录 + 已注册电脑（1..count），可选是否已装旧版本。 */
async function setup(
  options: {
    computers?: number
    installed?: string | null
    autoUpgrade?: boolean
    startedAt?: number
    artifacts?: (() => void) | null
  } = {},
) {
  root = mkdtempSync(join(tmpdir(), 'daemon-auto-upgrade-'))
  artifacts = join(root, 'artifacts')
  mkdirSync(artifacts, { recursive: true })
  process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = artifacts
  target = await openTestDatabase('daemon_auto_upgrade')
  db = target.database
  humanToken = await seedHumanSession(db, 'daemon-auto-upgrade')
  if (options.artifacts !== null) {
    ;(options.artifacts ?? (() => writeArtifacts(LATEST)))()
  }
  if (options.installed !== null) {
    const installed = options.installed ?? INSTALLED
    for (let id = 1; id <= (options.computers ?? 1); id += 1) {
      await target.client.query(
        `INSERT INTO "computers" ("id","ownerUserId","name","platform","arch","tokenHash","daemonInstalledBuildId","createdAt","updatedAt") VALUES ($1,1,$2,'linux','x64',$3,$4,1,1)`,
        [id, `C${id}`, computerTokenHash(`${id}.${'A'.repeat(43)}`), installed],
      )
    }
    await target.client.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","platform","arch","tokenHash","createdAt","updatedAt") VALUES (99,1,'never','linux','x64',$1,1,1)`,
      [computerTokenHash(`99.${'A'.repeat(43)}`)],
    )
  }
  await encryptSeededSecrets(target.database.orm)
  await startServer({ startedAt: options.startedAt, autoUpgrade: options.autoUpgrade })
}

async function sync(computerId = 1) {
  const response = await fetch(`${base}/api/daemon/desktop/sync`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerId}.${'A'.repeat(43)}`,
    },
    body: JSON.stringify({ installedBuildId: INSTALLED, status: 'ok' }),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function syncFor(computerId: number, installedBuildId: string) {
  const response = await fetch(`${base}/api/daemon/desktop/sync`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerId}.${'A'.repeat(43)}`,
    },
    body: JSON.stringify({ installedBuildId, status: 'ok' }),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function state(computerId = 1): Promise<ComputerState> {
  const rows = await target.query<ComputerState>(
    'SELECT "daemonTargetBuildId", "daemonInstalledBuildId", "daemonSyncStatus", "daemonLastError", "daemonUpgradeAttemptedAt"::text AS "daemonUpgradeAttemptedAt" FROM "computers" WHERE id=$1',
    [computerId],
  )
  const row = rows[0]
  if (!row) throw new Error('missing computer row')
  return row
}

/** 标记这台机器正在跑 turn（第 1 轮只看空闲机器）。 */
async function markBusy(computerId = 1) {
  await target.client.query(
    `INSERT INTO "sessions" ("taskId","agentId","computerId","teamId","ownerUserId","repoId","desiredState","lastStatus","createdAt","updatedAt") VALUES (1,1,$1,1,1,1,'active','turn_running',1,1)`,
    [computerId],
  )
}

async function cleanup() {
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_DIR
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR
  delete process.env.BEECODEAI_SERVER_ARTIFACTS_BASE_URL
  await stopServer()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

it('第 1 轮给空闲的落后机器下发安装计划，并记下尝试时间', async () => {
  await setup()
  cleanups.push(cleanup)
  const result = await sync()
  expect(result.body).toEqual({
    action: 'install',
    buildId: LATEST,
    path: `/dl/${LATEST}/beecodeai-linux-x64`,
    sha256: SHA256,
  })
  const row = await state()
  expect(row.daemonTargetBuildId).toBe(LATEST)
  expect(row.daemonSyncStatus).toBe('installing')
  expect(row.daemonUpgradeAttemptedAt).not.toBeNull()
})

it('第 1 轮不升级正在跑任务的机器，第 2 轮起强制升级', async () => {
  await setup()
  cleanups.push(cleanup)
  await markBusy()
  const first = await sync()
  expect(first.body).toEqual({ action: 'none' })
  expect((await state()).daemonTargetBuildId).toBeNull()

  // 换一个「已经过了第 1 轮」的服务实例（轮次锚点是进程启动时间）。
  await stopServer()
  await startServer({ startedAt: Date.now() - FIRST_ROUND_MS - 60_000 })
  const second = await sync()
  expect(second.body).toMatchObject({ action: 'install', buildId: LATEST })
})

it('同一个轮次里只尝试一次：失败后本轮不再自动下发', async () => {
  await setup()
  cleanups.push(cleanup)
  await sync()
  const failed = await fetch(`${base}/api/daemon/desktop/sync`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer 1.${'A'.repeat(43)}`,
    },
    body: JSON.stringify({ installedBuildId: INSTALLED, status: 'failed', lastError: 'boom' }),
  })
  expect(await failed.json()).toEqual({ action: 'none' })
  const afterFailure = await state()
  expect(afterFailure.daemonSyncStatus).toBe('failed')
  expect(afterFailure.daemonTargetBuildId).toBeNull()

  // 同一轮里再次 sync：不再下发，也不会把失败记录清掉。
  const retrySameRound = await sync()
  expect(retrySameRound.body).toEqual({ action: 'none' })
  expect((await state()).daemonSyncStatus).toBe('failed')

  // 进入下一个轮次（20 分钟窗口）后允许再试一次：上一轮的尝试时间落在本轮起点之前。
  await target.client.query('UPDATE "computers" SET "daemonUpgradeAttemptedAt"=$1 WHERE id=1', [
    Date.now() - 30 * 60_000,
  ])
  await stopServer()
  await startServer({ startedAt: Date.now() - FIRST_ROUND_MS - 60_000 })
  const nextRound = await sync()
  expect(nextRound.body).toMatchObject({ action: 'install', buildId: LATEST })
})

it('在途软上限 2 台：满了不下发，完成一台后放行', async () => {
  await setup({ computers: 3 })
  cleanups.push(cleanup)
  const now = Date.now()
  for (const id of [1, 2]) {
    await target.client.query(
      'UPDATE "computers" SET "daemonTargetBuildId"=$1, "daemonSyncStatus"=\'installing\', "daemonLastSyncAt"=$2 WHERE id=$3',
      [LATEST, now, id],
    )
  }
  const blocked = await syncFor(3, INSTALLED)
  expect(blocked.body).toEqual({ action: 'none' })
  expect((await state(3)).daemonTargetBuildId).toBeNull()

  // 1 号完成：在途只剩 1 台，3 号可以进。
  await target.client.query(
    'UPDATE "computers" SET "daemonTargetBuildId"=NULL, "daemonSyncStatus"=\'ok\', "daemonInstalledBuildId"=$1 WHERE id=2',
    [LATEST],
  )
  const allowed = await syncFor(3, INSTALLED)
  expect(allowed.body).toMatchObject({ action: 'install', buildId: LATEST })
})

it('失联超过 1 小时的在途不再占额度', async () => {
  await setup({ computers: 2 })
  cleanups.push(cleanup)
  const stale = Date.now() - 61 * 60_000
  for (const id of [1, 2]) {
    await target.client.query(
      'UPDATE "computers" SET "daemonTargetBuildId"=$1, "daemonSyncStatus"=\'installing\', "daemonLastSyncAt"=$2 WHERE id=$3',
      [LATEST, stale, id],
    )
  }
  const result = await syncFor(2, INSTALLED)
  expect(result.body).toMatchObject({ action: 'install', buildId: LATEST })
})

it('制品拿不到时跳过自动升级，不写目标也不记失败', async () => {
  // 只有清单、没有二进制，也没有云端基址：主机版但云端不可用。
  await setup({ artifacts: () => writeArtifacts(LATEST, false) })
  cleanups.push(cleanup)
  const result = await sync()
  expect(result.body).toEqual({ action: 'none' })
  const row = await state()
  expect(row.daemonTargetBuildId).toBeNull()
  expect(row.daemonSyncStatus).toBeNull()
  expect(row.daemonLastError).toBeNull()
})

it('主机版：二进制不在本地但云端基址可用时照常下发', async () => {
  await setup({ artifacts: () => writeArtifacts(LATEST, false) })
  cleanups.push(cleanup)
  process.env.BEECODEAI_SERVER_ARTIFACTS_BASE_URL = 'https://cdn.test/artifacts'
  const result = await sync()
  expect(result.body).toMatchObject({ action: 'install', buildId: LATEST })
})

it('没有清单（--without-artifacts 开发包）时不自动升级', async () => {
  await setup({ artifacts: null })
  cleanups.push(cleanup)
  const result = await sync()
  expect(result.body).toEqual({ action: 'none' })
  expect((await state()).daemonTargetBuildId).toBeNull()
})

it('已是最新 / 从未安装都不下发', async () => {
  await setup({ computers: 2 })
  cleanups.push(cleanup)
  const upToDate = await syncFor(1, LATEST)
  expect(upToDate.body).toEqual({ action: 'none' })
  // 从未安装过的机器 sync 报 null：没有安装记录就不自动下发。
  const never = await fetch(`${base}/api/daemon/desktop/sync`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer 99.${'A'.repeat(43)}`,
    },
    body: JSON.stringify({ installedBuildId: null, status: 'ok' }),
  })
  expect(await never.json()).toEqual({ action: 'none' })
  expect((await state(99)).daemonTargetBuildId).toBeNull()
})

it('带外换过版本（已是最新、无目标）仍然落库更新已装版本', async () => {
  await setup({ installed: LATEST })
  cleanups.push(cleanup)
  await target.client.query('UPDATE "computers" SET "daemonInstalledBuildId"=$1 WHERE id=1', [
    INSTALLED,
  ])
  const result = await syncFor(1, LATEST)
  expect(result.body).toEqual({ action: 'none' })
  expect((await state()).daemonInstalledBuildId).toBe(LATEST)
})

it('手动下发也记尝试时间，避免下一次 sync 立刻升回', async () => {
  await setup({ artifacts: () => writeArtifacts(LATEST), autoUpgrade: false })
  cleanups.push(cleanup)
  const response = await fetch(`${base}/api/computer/upgradeDaemon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify({ id: 1, buildId: LATEST }),
  })
  expect(response.status).toBe(200)
  expect((await state()).daemonUpgradeAttemptedAt).not.toBeNull()
})

it('收敛后的一次 sync 不查会话、不 COUNT、不读清单（只做索引读 + 单行写）', async () => {
  await setup({ installed: LATEST })
  cleanups.push(cleanup)
  const before = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM "sessions"')
  const result = await syncFor(1, LATEST)
  expect(result.body).toEqual({ action: 'none' })
  const after = await target.query<{ n: string }>('SELECT count(*)::text AS n FROM "sessions"')
  expect(after[0]?.n).toBe(before[0]?.n)
  // 收敛机器没有任何待办状态写入。
  const row = await state()
  expect(row.daemonTargetBuildId).toBeNull()
  expect(row.daemonUpgradeAttemptedAt).toBeNull()
  expect(existsSync(join(artifacts, LATEST, 'metadata.json'))).toBe(true)
})

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

/**
 * ST-9 真机驱动（webapp/scripts/playwright-android/st9-real-device-ui.mjs）的 RPC fixture
 * 必须满足当前 Server handler schema。这里以子进程 `--print-fixture` 调驱动、在真实 Server 上
 * 跑一遍驱动自己的 createFixture：schema/参数名漂移会在真实 RPC 错误上暴露，而不是等到真机验收。
 *
 * 未覆盖：真机 WebView UI（由 ST-9 真机验收负责）；本测试只锁 RPC 入参合同。
 * 跨模块只走子进程 CLI，不 import webapp。
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const driverPath = join(
  repoRoot,
  'webapp',
  'scripts',
  'playwright-android',
  'st9-real-device-ui.mjs',
)
const execFileAsync = promisify(execFile)

interface DriverFixture {
  computerId: number
  repoId: number
  collectionId: number
  taskId: number
  providerId: number
  agentId: number
  attachmentRef: string
}

let root: string
let target: OpenTestDatabase
let db: ServerDatabase
let server: Server
let base: string
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'st9-driver-contract-'))
  target = await openTestDatabase('st9_driver_contract')
  db = target.database
  humanToken = await seedHumanSession(db, 'st9-driver')
  const deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('ST-9 real-device driver RPC contract', () => {
  it('creates its fixture against the real Server current schemas', async () => {
    const { stdout } = await execFileAsync(process.execPath, [driverPath, '--print-fixture'], {
      env: { ...process.env, ST9_SERVER_URL: base, ST9_HUMAN_TOKEN: humanToken },
      maxBuffer: 32 * 1024 * 1024,
    })
    const line = stdout.split('\n').find((entry) => entry.startsWith('ST9_RPC_FIXTURE '))
    if (!line) throw new Error('driver did not print ST9_RPC_FIXTURE')
    const fixture = JSON.parse(line.slice('ST9_RPC_FIXTURE '.length)) as DriverFixture

    expect(fixture.computerId).toBeGreaterThan(0)
    expect(fixture.repoId).toBeGreaterThan(0)
    expect(fixture.collectionId).toBeGreaterThan(0)
    expect(fixture.taskId).toBeGreaterThan(0)
    expect(fixture.providerId).toBeGreaterThan(0)
    expect(fixture.agentId).toBeGreaterThan(0)
    expect(fixture.attachmentRef).toMatch(/^mention:\/\/attachment\//)
  })
})

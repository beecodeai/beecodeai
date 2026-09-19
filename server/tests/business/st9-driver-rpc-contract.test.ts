import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFixture,
  RpcClient,
} from '../../../webapp/scripts/playwright-android/st9-real-device-ui.mjs'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

/**
 * ST-9 真机驱动（webapp/scripts/playwright-android/st9-real-device-ui.mjs）的 RPC fixture
 * 必须满足当前 Server handler schema。这里把 createFixture 直接跑在真实 Server 上：
 * 驱动里的每个请求都是 driver 实际会发的参数，schema/参数名漂移会在这里以真实 RPC 错误暴露，
 * 而不是等到 Android 真机验收才报错。
 *
 * 未覆盖：真机 WebView UI（由 ST-9 真机验收负责）；本测试只锁 RPC 入参合同。
 */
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

function authenticatedRpc(): RpcClient {
  return new RpcClient(base, (input, init) =>
    fetch(input, {
      ...init,
      headers: {
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
        ...humanHeaders(humanToken),
      },
    }),
  )
}

describe('ST-9 real-device driver RPC contract', () => {
  it('creates its fixture against the real Server current schemas', async () => {
    const rpc = authenticatedRpc()
    await rpc.call('computer/create', { name: 'Local acceptance computer' })

    const fixture = await createFixture(rpc, {
      providerBaseUrl: 'http://127.0.0.1:1',
      attachmentBytes: Buffer.from('ST-9 driver contract fixture\n'),
    })

    expect(fixture.computerId).toBeGreaterThan(0)
    expect(fixture.repoId).toBeGreaterThan(0)
    expect(fixture.collectionId).toBeGreaterThan(0)
    expect(fixture.taskId).toBeGreaterThan(0)
    expect(fixture.providerId).toBeGreaterThan(0)
    expect(fixture.agentId).toBeGreaterThan(0)
    expect(fixture.attachmentRef).toMatch(/^mention:\/\/attachment\//)
  })
})

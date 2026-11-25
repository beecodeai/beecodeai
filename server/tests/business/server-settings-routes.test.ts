import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { auditEvents, serverSettings } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let adminToken: string
let memberToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'server-settings-routes-attachments')

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('server_settings_routes')
  adminToken = await seedHumanSession(target.database, 'settings-admin', { isSuperAdmin: true })
  memberToken = await seedHumanSession(target.database, 'settings-member')
  const app = buildApp({
    deps: createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'https://center.example.test',
      attachmentDir,
    }),
    router: createRouter(),
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}, token = adminToken) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('serverSettings', () => {
  it('defaults to enabled with no row', async () => {
    const { response, body } = await rpc('serverSettings/get')
    expect(response.status).toBe(200)
    expect(body).toEqual({ reportUsageStats: true, updatedAt: null })
  })

  it('persists the toggle and writes an audit event in the same request', async () => {
    const updated = await rpc('serverSettings/update', { reportUsageStats: false })
    expect(updated.response.status).toBe(200)
    expect(updated.body.reportUsageStats).toBe(false)
    expect(typeof updated.body.updatedAt).toBe('number')

    const read = await rpc('serverSettings/get')
    expect(read.body).toEqual({ reportUsageStats: false, updatedAt: updated.body.updatedAt })

    const [row] = await target.database.orm.select().from(serverSettings)
    expect(row?.reportUsageStats).toBe(false)
    const [event] = await target.database.orm.select().from(auditEvents)
    expect(event?.action).toBe('serverSettings/update')
    expect(event?.after).toEqual({ reportUsageStats: false })
  })

  it('rejects members', async () => {
    const { response } = await rpc('serverSettings/get', {}, memberToken)
    expect(response.status).toBe(403)
  })
})

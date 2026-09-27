import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { resolveRepoReadActor } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { makeHandlerCtx } from '../../src/rpc.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let tokenA: string
let tokenB: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'collection-ownership-'))
  target = await openTestDatabase('collection_ownership')
  tokenA = await seedHumanSession(target.database, 'collection-a')
  tokenB = await seedHumanSession(target.database, 'collection-b')
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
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

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('collection ownership', () => {
  it('creates and lists only the owner collections', async () => {
    const created = await rpc('collection/create', { name: 'Alpha' }, tokenA)
    expect(created.response.status).toBe(200)
    expect(created.body).not.toHaveProperty('ownerUserId')

    const listA = await rpc('collection/list', {}, tokenA)
    expect((listA.body.items as Array<{ name: string }>).map((item) => item.name)).toEqual([
      'Alpha',
    ])
    const listB = await rpc('collection/list', {}, tokenB)
    expect(listB.body.items).toEqual([])
  })

  it('returns 403 for a foreign collection and 404 for a missing one', async () => {
    const created = await rpc('collection/create', { name: 'Alpha' }, tokenA)
    const id = created.body.id as number

    for (const [method, params] of [
      ['collection/get', { id }],
      ['collection/update', { id, name: 'Renamed' }],
      ['collection/delete', { id }],
    ] as const) {
      const denied = await rpc(method, params, tokenB)
      expect(denied.response.status).toBe(403)
      expect(denied.body.code).toBe('PermissionDenied')
    }

    const missing = await rpc('collection/get', { id: 999999 }, tokenB)
    expect(missing.response.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')

    const own = await rpc('collection/get', { id }, tokenA)
    expect(own.response.status).toBe(200)
    expect(own.body.name).toBe('Alpha')
  })

  it('enforces case-insensitive names per owner, not globally', async () => {
    const first = await rpc('collection/create', { name: 'Work' }, tokenA)
    expect(first.response.status).toBe(200)

    const duplicate = await rpc('collection/create', { name: 'work' }, tokenA)
    expect(duplicate.response.status).toBe(409)
    expect(duplicate.body.code).toBe('ObjectAlreadyExists')

    const otherOwner = await rpc('collection/create', { name: 'work' }, tokenB)
    expect(otherOwner.response.status).toBe(200)
  })

  it('resolves an agent principal to its computer owner', async () => {
    const owner = await target.one<{ id: number }>('SELECT "id" FROM "users" ORDER BY "id" LIMIT 1')
    const computer = await target.one<{ id: number }>(
      `INSERT INTO "computers" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,'C',1,1) RETURNING "id"`,
      [owner?.id],
    )
    const actor = await resolveRepoReadActor(
      makeHandlerCtx(deps, 'test', {
        agentPrincipal: {
          audience: 'computer',
          computerId: computer?.id as number,
          sessionId: 1,
          taskId: 1,
          agentId: 1,
        },
      }),
    )
    expect(actor).toEqual({ userId: owner?.id, isSuperAdmin: false })
  })
})

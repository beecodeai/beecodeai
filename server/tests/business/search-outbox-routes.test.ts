import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { searchOutbox } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'search-outbox-attachments')

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('search_outbox_routes')
  humanToken = await seedHumanSession(target.database, 'search-outbox-routes')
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
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepo(name: string) {
  const result = await rpc('repo/create', {
    name,
    repoType: 'git',
    gitUrl: `https://example.test/${name}.git`,
  })
  expect(result.response.status).toBe(200)
  return Number(result.body.id)
}

describe('search outbox route integration', () => {
  it('enqueues Task create and only actual indexed Task field changes', async () => {
    const repoId = await createRepo('search-one')
    const created = await rpc('task/create', {
      repoId,
      title: 'Original',
      description: 'Body',
    })
    expect(created.response.status).toBe(200)
    const taskId = Number(created.body.id)

    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { kind: 'task', sourceId: taskId },
    ])

    await rpc('task/update', { id: taskId, title: 'Original', isRecurring: true })
    expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(1)

    await rpc('task/update', { id: taskId, description: 'Changed body' })
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { kind: 'task', sourceId: taskId },
      { kind: 'task', sourceId: taskId },
    ])
  })

  it('refreshes the Task and its eligible non-empty Events after a Repo change', async () => {
    const originalRepoId = await createRepo('search-source')
    const targetRepoId = await createRepo('search-target')
    const created = await rpc('task/create', { repoId: originalRepoId, title: 'Move me' })
    const taskId = Number(created.body.id)
    await rpc('comment/create', { taskId, content: 'event text' })
    await rpc('comment/create', { taskId, content: '   ' })
    const before = await target.database.orm.select().from(searchOutbox)
    const indexedEvent = before.find((row) => row.kind === 'event')
    expect(indexedEvent).toBeDefined()

    const changed = await rpc('task/changeRepo', { id: taskId, repoId: targetRepoId })
    expect(changed.response.status).toBe(200)

    const rows = await target.database.orm.select().from(searchOutbox)
    expect(rows.filter((row) => row.kind === 'task' && row.sourceId === taskId)).toHaveLength(2)
    expect(
      rows.filter((row) => row.kind === 'event' && row.sourceId === indexedEvent?.sourceId),
    ).toHaveLength(2)
  })
})

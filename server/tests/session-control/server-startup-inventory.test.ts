import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ServerDependencies } from '../../src/dependencies.js'
import { BeeCodeAIServer } from '../../src/server.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const daemons: Server[] = []
const roots: string[] = []
const centers: BeeCodeAIServer[] = []
const databases: OpenTestDatabase[] = []

afterEach(async () => {
  await Promise.all(centers.splice(0).map((server) => server.stop()))
  await Promise.all(
    daemons
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  await Promise.all(databases.splice(0).map((database) => database.cleanup()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fakeDaemon(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler)
  daemons.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('DaemonAddressUnavailable')
  return `http://127.0.0.1:${address.port}`
}

async function seed(endpoint: string) {
  const target = await openTestDatabase('startup_inventory')
  databases.push(target)
  await target.client.query(
    `INSERT INTO "computers" ("id","name","daemonEndpoint","createdAt","updatedAt") VALUES (1,'C',$1,1,1)`,
    [endpoint],
  )
  await target.client.query(`
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','x',1,1);
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","createdAt","updatedAt") VALUES (1,1,'T','','open','[1]'::jsonb,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,1,1,'active','preparing',1,1,1);
  `)
  await target.syncIdentities()
  return target
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('condition timeout')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

function dependencies(server: BeeCodeAIServer) {
  return (server as unknown as { dependencies: ServerDependencies | null }).dependencies
}

describe('server startup inventory', () => {
  it('cleans database and websocket resources when listen fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'server-listen-failure-'))
    roots.push(root)
    const blocker = createServer()
    daemons.push(blocker)
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    if (!address || typeof address === 'string') throw new Error('BlockerAddressUnavailable')
    const target = await openTestDatabase('startup_listen_failure')
    databases.push(target)
    const server = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '127.0.0.1',
      port: address.port,
    })
    await expect(server.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await expect(server.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    daemons.splice(daemons.indexOf(blocker), 1)
  })

  it('rebuilds inventory after restart and preserves it when a later startup pull fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'server-restart-inventory-'))
    roots.push(root)
    let statusMode: 'success' | 'failure' = 'failure'
    let statusCalls = 0
    const endpoint = await fakeDaemon((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/session/status')) {
        statusCalls++
        if (statusMode === 'failure') {
          res.statusCode = 500
          res.end(JSON.stringify({ code: 'offline', message: 'offline' }))
        } else
          res.end(
            JSON.stringify({
              sessions: [
                {
                  sessionId: 1,
                  runtimePresent: true,
                  lastStatus: 'idle',
                  workdir: '/runtime/s',
                },
              ],
            }),
          )
        return
      }
      if (req.url?.endsWith('/session/ensure')) {
        res.end(JSON.stringify({ status: 'already_exists', lastStatus: 'idle' }))
        return
      }
      res.end(JSON.stringify({ status: 'accepted' }))
    })
    const target = await seed(endpoint)

    const first = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    centers.push(first)
    await first.start()
    if (!dependencies(first)) throw new Error('MissingServerDependencies')
    await until(() => statusCalls === 1)
    expect(await target.one('SELECT "lastStatus" FROM "sessions" WHERE "id"=1')).toMatchObject({
      lastStatus: 'preparing',
    })
    await first.stop()
    centers.splice(centers.indexOf(first), 1)

    statusMode = 'success'
    const restarted = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '127.0.0.1',
      port: 0,
    })
    centers.push(restarted)
    await restarted.start()
    const restartedDeps = dependencies(restarted)
    if (!restartedDeps) throw new Error('MissingServerDependencies')
    const published: unknown[] = []
    restartedDeps.globalEvents.subscribe((event) => published.push(event))
    await until(
      async () =>
        (
          await target.one<{ lastStatus: string }>(
            'SELECT "lastStatus" FROM "sessions" WHERE "id"=1',
          )
        )?.lastStatus === 'idle',
    )
    expect(published).toHaveLength(1)
    await restarted.stop()
    centers.splice(centers.indexOf(restarted), 1)

    statusMode = 'failure'
    const callsBeforeFailure = statusCalls
    const failedRestart = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '127.0.0.1',
      port: 0,
    })
    centers.push(failedRestart)
    await failedRestart.start()
    const failedDeps = dependencies(failedRestart)
    if (!failedDeps) throw new Error('MissingServerDependencies')
    const failedPublished: unknown[] = []
    failedDeps.globalEvents.subscribe((event) => failedPublished.push(event))
    await until(() => statusCalls > callsBeforeFailure)
    expect(await target.one('SELECT "lastStatus" FROM "sessions" WHERE "id"=1')).toMatchObject({
      lastStatus: 'idle',
    })
    expect(failedPublished).toEqual([])
  })

  it('aborts a startup inventory pull on shutdown without writing or publishing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'server-shutdown-inventory-'))
    roots.push(root)
    let statusStarted = false
    const endpoint = await fakeDaemon((req, res) => {
      if (req.url?.endsWith('/session/status')) {
        statusStarted = true
        return
      }
      res.setHeader('content-type', 'application/json')
      if (req.url?.endsWith('/session/ensure'))
        res.end(JSON.stringify({ status: 'already_exists', lastStatus: 'idle' }))
      else res.end(JSON.stringify({ status: 'accepted' }))
    })
    const target = await seed(endpoint)

    const server = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    centers.push(server)
    await server.start()
    const deps = dependencies(server)
    if (!deps) throw new Error('MissingServerDependencies')
    const published: unknown[] = []
    deps.globalEvents.subscribe((event) => published.push(event))
    await until(() => statusStarted)
    const before = await target.one('SELECT * FROM "sessions" WHERE "id"=1')

    await server.stop()
    centers.splice(centers.indexOf(server), 1)
    expect(
      (deps.coordinator as unknown as { inventoryJobs: Map<string, unknown> }).inventoryJobs.size,
    ).toBe(0)
    expect((deps.statusProjector as unknown as { tails: Map<string, unknown> }).tails.size).toBe(0)

    expect(await target.one('SELECT * FROM "sessions" WHERE "id"=1')).toEqual(before)
    expect(published).toEqual([])
  })
})

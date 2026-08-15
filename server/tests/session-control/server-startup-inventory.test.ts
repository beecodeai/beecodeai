import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import { BeeCodeAIServer } from '../../src/server.js'

const daemons: Server[] = []
const roots: string[] = []
const centers: BeeCodeAIServer[] = []

afterEach(async () => {
  await Promise.all(centers.splice(0).map((server) => server.stop()))
  await Promise.all(
    daemons
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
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

function seed(path: string, endpoint: string) {
  const database = openDatabase(path)
  database.sqlite.exec(`
    INSERT INTO computers VALUES('c','C','${endpoint}',NULL,1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','x',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','c','claude',1,1);
    INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,createdAt,updatedAt) VALUES('t',1,'r','T','','open','["a"]',1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,lastStatus,lastStatusAt,createdAt,updatedAt) VALUES('s','t','a','c','active','preparing',1,1,1);
  `)
  database.close()
}

async function until(check: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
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
    const server = new BeeCodeAIServer({
      databasePath: join(root, 'server.db'),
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
    const path = join(root, 'server.db')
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
                  sessionId: 's',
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
    seed(path, endpoint)

    const first = new BeeCodeAIServer({ databasePath: path, host: '127.0.0.1', port: 0 })
    centers.push(first)
    await first.start()
    const firstDb = dependencies(first)?.db.sqlite
    if (!firstDb) throw new Error('MissingServerDependencies')
    await until(() => statusCalls === 1)
    expect(firstDb.prepare("SELECT lastStatus FROM sessions WHERE id='s'").get()).toMatchObject({
      lastStatus: 'preparing',
    })
    await first.stop()
    centers.splice(centers.indexOf(first), 1)

    statusMode = 'success'
    const restarted = new BeeCodeAIServer({ databasePath: path, host: '127.0.0.1', port: 0 })
    centers.push(restarted)
    await restarted.start()
    const restartedDeps = dependencies(restarted)
    if (!restartedDeps) throw new Error('MissingServerDependencies')
    const published: unknown[] = []
    restartedDeps.globalEvents.subscribe((event) => published.push(event))
    await until(
      () =>
        (
          restartedDeps.db.sqlite.prepare("SELECT lastStatus FROM sessions WHERE id='s'").get() as {
            lastStatus: string
          }
        ).lastStatus === 'idle',
    )
    expect(published).toHaveLength(1)
    await restarted.stop()
    centers.splice(centers.indexOf(restarted), 1)

    statusMode = 'failure'
    const callsBeforeFailure = statusCalls
    const failedRestart = new BeeCodeAIServer({ databasePath: path, host: '127.0.0.1', port: 0 })
    centers.push(failedRestart)
    await failedRestart.start()
    const failedDeps = dependencies(failedRestart)
    if (!failedDeps) throw new Error('MissingServerDependencies')
    const failedPublished: unknown[] = []
    failedDeps.globalEvents.subscribe((event) => failedPublished.push(event))
    await until(() => statusCalls > callsBeforeFailure)
    expect(
      failedDeps.db.sqlite.prepare("SELECT lastStatus FROM sessions WHERE id='s'").get(),
    ).toMatchObject({ lastStatus: 'idle' })
    expect(failedPublished).toEqual([])
  })

  it('aborts a startup inventory pull on shutdown without writing or publishing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'server-shutdown-inventory-'))
    roots.push(root)
    const path = join(root, 'server.db')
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
    seed(path, endpoint)

    const server = new BeeCodeAIServer({ databasePath: path, host: '127.0.0.1', port: 0 })
    centers.push(server)
    await server.start()
    const deps = dependencies(server)
    if (!deps) throw new Error('MissingServerDependencies')
    const published: unknown[] = []
    deps.globalEvents.subscribe((event) => published.push(event))
    await until(() => statusStarted)
    const before = deps.db.sqlite.prepare("SELECT * FROM sessions WHERE id='s'").get()

    await server.stop()
    centers.splice(centers.indexOf(server), 1)
    expect(
      (deps.coordinator as unknown as { inventoryJobs: Map<string, unknown> }).inventoryJobs.size,
    ).toBe(0)
    expect((deps.statusProjector as unknown as { tails: Map<string, unknown> }).tails.size).toBe(0)

    const reopened = openDatabase(path)
    expect(reopened.sqlite.prepare("SELECT * FROM sessions WHERE id='s'").get()).toEqual(before)
    reopened.close()
    expect(published).toEqual([])
  })
})

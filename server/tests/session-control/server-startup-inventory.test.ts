import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

describe('server startup cleanup', () => {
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
})

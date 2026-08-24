import { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcceptanceEngine } from '../../src/acceptance-engine.js'
import { AcceptanceProductClient } from '../../src/acceptance-product-client.js'
import { BeeCodeAIServer } from '../../src/server.js'
import { SessionCoordinator } from '../../src/session-coordinator.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const servers: BeeCodeAIServer[] = []
const databases: TestDatabase[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
  await Promise.all(databases.splice(0).map((database) => database.drop()))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('Server acceptance lifecycle', () => {
  it('recovers acceptance runs before Session Coordinator startup', async () => {
    const events: string[] = []
    vi.spyOn(AcceptanceEngine.prototype, 'recoverForStartup').mockImplementation(async () => {
      events.push('acceptance-recover')
    })
    vi.spyOn(SessionCoordinator.prototype, 'startup').mockImplementation(async () => {
      events.push('coordinator-startup')
    })
    const target = await createTestDatabase('acceptance_startup_order')
    databases.push(target)
    const server = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '127.0.0.1',
      port: 0,
    })
    servers.push(server)

    await server.start()

    expect(events).toEqual(['acceptance-recover', 'coordinator-startup'])
  })

  it('awaits acceptance engine stop before closing the PostgreSQL pool', async () => {
    const events: string[] = []
    let releaseEngineStop = () => undefined
    const engineStopped = new Promise<void>((resolve) => {
      releaseEngineStop = resolve
    })
    vi.spyOn(AcceptanceEngine.prototype, 'recoverForStartup').mockResolvedValue()
    vi.spyOn(SessionCoordinator.prototype, 'startup').mockResolvedValue()
    vi.spyOn(AcceptanceEngine.prototype, 'stop').mockImplementation(async () => {
      events.push('acceptance-stop')
      await engineStopped
    })
    const originalEnd = Pool.prototype.end
    vi.spyOn(Pool.prototype, 'end').mockImplementation(async function () {
      events.push('database-close')
      await originalEnd.call(this)
    })
    const target = await createTestDatabase('acceptance_shutdown_order')
    databases.push(target)
    const server = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '127.0.0.1',
      port: 0,
    })
    servers.push(server)
    await server.start()

    const stopping = server.stop()
    try {
      await vi.waitFor(() => expect(events).toEqual(['acceptance-stop']))
    } finally {
      releaseEngineStop()
    }
    await stopping
    servers.splice(servers.indexOf(server), 1)
    expect(events).toEqual(['acceptance-stop', 'database-close'])
  })

  it('binds the product client to the actual loopback listener instead of publicUrl', async () => {
    const endpoints: string[] = []
    vi.stubEnv('BEECODEAI_SERVER_PUBLIC_URL', 'https://public.example.invalid')
    vi.spyOn(AcceptanceEngine.prototype, 'recoverForStartup').mockResolvedValue()
    vi.spyOn(SessionCoordinator.prototype, 'startup').mockResolvedValue()
    vi.spyOn(AcceptanceProductClient.prototype, 'bindBaseUrl').mockImplementation((endpoint) => {
      endpoints.push(endpoint)
    })
    const target = await createTestDatabase('acceptance_product_endpoint')
    databases.push(target)
    const server = new BeeCodeAIServer({
      databaseUrl: target.appUrl,
      host: '0.0.0.0',
      port: 0,
    })
    servers.push(server)

    const address = await server.start()

    expect(endpoints).toEqual([`http://127.0.0.1:${address.port}`])
  })
})

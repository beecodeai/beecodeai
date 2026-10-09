import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const OLD_ACCEPTANCE_METHODS = [
  'acceptance/start',
  'acceptance/status',
  'acceptance/cancel',
  'acceptance/getReport',
  'acceptance/listRuns',
]
const FAULT_METHODS = ['acceptance/terminateWorker', 'acceptance/terminateDaemon']

describe('Server acceptance route surface', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each(['dev', 'prod'])('omits all acceptance methods in %s', (environment) => {
    vi.stubEnv('BEECODEAI_SERVER_ENV', environment)
    const methods = createRouter().methods()

    for (const method of [...OLD_ACCEPTANCE_METHODS, ...FAULT_METHODS])
      expect(methods).not.toContain(method)
  })

  it('registers only the two stateless fault methods in acceptance', () => {
    vi.stubEnv('BEECODEAI_SERVER_ENV', 'acceptance')
    const methods = createRouter().methods()

    for (const method of OLD_ACCEPTANCE_METHODS) expect(methods).not.toContain(method)
    for (const method of FAULT_METHODS) expect(methods).toContain(method)
  })

  it('does not retain the removed persistent acceptance control plane', () => {
    const sourceRoot = join(import.meta.dirname, '../../src')
    const removedFiles = [
      'acceptance-case-repository.ts',
      'acceptance-composition.ts',
      'acceptance-contract.ts',
      'acceptance-engine.ts',
      'acceptance-fixture-agent.ts',
      'acceptance-fixture-create.ts',
      'acceptance-fixture-service.ts',
      'acceptance-fixture-shared.ts',
      'acceptance-postgres-error.ts',
      'acceptance-product-client.ts',
      'acceptance-report.ts',
      'acceptance-repository-shared.ts',
      'acceptance-repository.ts',
      'acceptance-routes.ts',
      'acceptance-runtime-observation.ts',
      'acceptance-runtime-prompts.ts',
      'acceptance-runtime-scenario-contract.ts',
      'acceptance-runtime-scenario-executor.ts',
      'acceptance-runtime-subscription.ts',
      'acceptance-service.ts',
      'acceptance-target-validation.ts',
      'runtime-suite-driver.ts',
    ]
    for (const file of removedFiles) expect(existsSync(join(sourceRoot, file)), file).toBe(false)

    const schema = readFileSync(join(sourceRoot, 'db/schema.ts'), 'utf8')
    expect(schema).not.toMatch(/acceptanceRuns|acceptanceCases|acceptanceRunId|formalEligible/)
    const migrationRoot = join(import.meta.dirname, '../../drizzle')
    const migrationName = readdirSync(migrationRoot).find((name) => name.endsWith('.sql'))
    expect(migrationName).toBeDefined()
    const migration = readFileSync(join(migrationRoot, migrationName as string), 'utf8')
    expect(migration).not.toMatch(/acceptanceRuns|acceptanceCases|acceptanceRunId|formalEligible/)
  })
})

describe('Server acceptance fault forwarding', () => {
  const instanceId = '11111111-1111-4111-8111-111111111111'
  let target: OpenTestDatabase
  let database: ServerDatabase
  let daemon: Server
  let api: Server
  let baseUrl: string
  let daemonUrl: string
  let humanToken: string
  let calls: Array<{ path: string; body: unknown }>

  beforeEach(async () => {
    vi.stubEnv('BEECODEAI_SERVER_ENV', 'acceptance')
    calls = []
    daemon = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
      calls.push({ path: request.url ?? '', body })
      const responseBody = request.url?.endsWith('/terminateWorker')
        ? {
            status: 'terminated',
            computerId: 1,
            daemonInstanceId: instanceId,
            sessionId: 7,
            workerInstanceId: 'worker-instance-1',
          }
        : {
            status: 'scheduled',
            computerId: 1,
            daemonInstanceId: instanceId,
            exitCode: 1,
          }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(responseBody))
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    const daemonAddress = daemon.address()
    if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('daemon address')
    daemonUrl = `http://127.0.0.1:${daemonAddress.port}`

    target = await openTestDatabase('acceptance_fault_routes')
    database = target.database
    humanToken = await seedHumanSession(database, 'acceptance-fault-routes')
    await target.client.query(
      `INSERT INTO "computers" ("id","ownerUserId","name","instanceId","createdAt","updatedAt") VALUES (1,1,'C1',$1,1,1)`,
      [instanceId],
    )
    setTestDaemonEndpoint(1, daemonUrl)
    const deps = createServerDependencies(database, {
      daemonTransport: createTestDaemonTransport(database),
      publicUrl: 'https://center.test',
      daemonTimeoutMs: 500,
    })
    const app = buildApp({ deps, router: createRouter() })
    api = createServer(toNodeHandler(app, deps))
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
    const apiAddress = api.address()
    if (!apiAddress || typeof apiAddress === 'string') throw new Error('api address')
    baseUrl = `http://127.0.0.1:${apiAddress.port}`
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await new Promise<void>((resolve) => api.close(() => resolve()))
    await new Promise<void>((resolve) => daemon.close(() => resolve()))
    await target.cleanup()
  })

  async function rpc(method: string, body: unknown) {
    const response = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'request-1',
        ...humanHeaders(humanToken),
      },
      body: JSON.stringify(body),
    })
    return { response, body: await response.json() }
  }

  it('forwards each dangerous request once with the exact current generation', async () => {
    const worker = await rpc('acceptance/terminateWorker', {
      computerId: 1,
      daemonInstanceId: instanceId,
      sessionId: 7,
    })
    expect(worker.response.status).toBe(200)
    expect(worker.body).toEqual({
      status: 'terminated',
      computerId: 1,
      daemonInstanceId: instanceId,
      sessionId: 7,
      workerInstanceId: 'worker-instance-1',
    })

    const daemonResult = await rpc('acceptance/terminateDaemon', {
      computerId: 1,
      daemonInstanceId: instanceId,
    })
    expect(daemonResult.response.status).toBe(200)
    expect(daemonResult.body).toEqual({
      status: 'scheduled',
      computerId: 1,
      daemonInstanceId: instanceId,
      exitCode: 1,
    })
    expect(calls).toEqual([
      {
        path: '/api/daemon/acceptance/terminateWorker',
        body: { computerId: 1, daemonInstanceId: instanceId, sessionId: 7 },
      },
      {
        path: '/api/daemon/acceptance/terminateSelf',
        body: { computerId: 1, daemonInstanceId: instanceId },
      },
    ])
  })

  it('rejects a stale generation without contacting the Daemon', async () => {
    const result = await rpc('acceptance/terminateWorker', {
      computerId: 1,
      daemonInstanceId: 'stale-instance',
      sessionId: 7,
    })

    expect(result.response.status).toBe(409)
    expect(result.body).toMatchObject({ code: 'DaemonIdentityChanged' })
    expect(calls).toEqual([])
  })
})

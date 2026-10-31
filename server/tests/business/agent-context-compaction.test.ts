import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let server: Server
let baseUrl: string
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-context-compaction-'))
  target = await openTestDatabase('agent_context_compaction')
  humanToken = await seedHumanSession(target.database, 'agent-context-compaction')
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createComputer() {
  await rpc('computer/create', { id: 'ignored', name: '开发电脑' })
}

async function createAgent(runtimeType: string, contextCompactionPercent?: unknown) {
  return rpc('agent/create', {
    name: `agent-${runtimeType}-${String(contextCompactionPercent)}`,
    computerId: 1,
    runtimeType,
    ...(contextCompactionPercent === undefined ? {} : { contextCompactionPercent }),
  })
}

it('stores explicit 0–100 values, leaves omitted as null, and rejects out-of-range', async () => {
  await createComputer()

  const omitted = await createAgent('deepseekharness')
  expect(omitted.response.status).toBe(200)
  expect(omitted.body.contextCompactionPercent).toBeNull()

  // 0 是下界；45 不是 5 的倍数，证明后端只有 0–100，没有 5% 步进校验。
  const zero = await createAgent('deepseekharness', 0)
  expect(zero.response.status).toBe(200)
  expect(zero.body.contextCompactionPercent).toBe(0)

  const fortyFive = await createAgent('deepseekharness', 45)
  expect(fortyFive.response.status).toBe(200)
  expect(fortyFive.body.contextCompactionPercent).toBe(45)

  const forty = await createAgent('deepseekharness', 40)
  expect(forty.response.status).toBe(200)
  expect(forty.body.contextCompactionPercent).toBe(40)
  const agentId = forty.body.id as number

  const hundred = await rpc('agent/update', { id: agentId, contextCompactionPercent: 100 })
  expect(hundred.body.contextCompactionPercent).toBe(100)
  expect((await rpc('agent/get', { id: agentId })).body).toMatchObject({
    contextCompactionPercent: 100,
  })

  const cleared = await rpc('agent/update', { id: agentId, contextCompactionPercent: null })
  expect(cleared.body.contextCompactionPercent).toBeNull()

  for (const invalid of [-1, 101, 1.5, '40']) {
    const rejected = await createAgent('deepseekharness', invalid)
    expect(rejected.response.status, String(invalid)).toBe(400)
    expect(rejected.body.code, String(invalid)).toBe('InvalidParams')
  }
})

it('stores the field for non-DSH agents without displaying it', async () => {
  await createComputer()
  const created = await createAgent('claude', 40)
  expect(created.response.status).toBe(200)
  expect(created.body.contextCompactionPercent).toBe(40)
})

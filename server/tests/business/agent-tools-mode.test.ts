import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let database: ServerDatabase
let target: OpenTestDatabase
let server: Server
let baseUrl: string
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-tools-mode-'))
  target = await openTestDatabase('agent_tools_mode')
  database = target.database
  humanToken = await seedHumanSession(database, 'agent-tools-mode')
  const deps = createServerDependencies(database, {
    daemonTransport: createTestDaemonTransport(database),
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

async function createAgent(runtimeType: string, toolsMode: unknown = undefined) {
  return rpc('agent/create', {
    name: `agent-${runtimeType}-${String(toolsMode)}`,
    computerId: 1,
    runtimeType,
    ...(toolsMode === undefined ? {} : { toolsMode }),
  })
}

it('stores and reads back toolsMode for DeepSeek Harness agents', async () => {
  await createComputer()

  const withPtc = await createAgent('deepseekharness', 'ptc')
  expect(withPtc.response.status).toBe(200)
  expect(withPtc.body.toolsMode).toBe('ptc')

  const withoutMode = await createAgent('deepseekharness')
  expect(withoutMode.body.toolsMode).toBeNull()

  for (const invalid of ['both', 'foo', 1]) {
    const rejected = await createAgent('deepseekharness', invalid)
    expect(rejected.response.status, String(invalid)).toBe(400)
    expect(rejected.body.code, String(invalid)).toBe('InvalidParams')
  }
})

it('stores and reads back codemode for Pi agents', async () => {
  await createComputer()

  const withCodemode = await createAgent('pi', 'codemode')
  expect(withCodemode.response.status).toBe(200)
  expect(withCodemode.body.toolsMode).toBe('codemode')
  expect((await rpc('agent/get', { id: withCodemode.body.id as number })).body).toMatchObject({
    toolsMode: 'codemode',
  })

  const native = await createAgent('pi', 'native')
  expect(native.response.status).toBe(200)
  expect(native.body.toolsMode).toBe('native')

  const cleared = await rpc('agent/update', {
    id: withCodemode.body.id as number,
    toolsMode: null,
  })
  expect(cleared.body.toolsMode).toBeNull()
})

it('rejects tools mode values owned by another runtime', async () => {
  await createComputer()

  const piPtc = await createAgent('pi', 'ptc')
  expect(piPtc.response.status).toBe(400)
  expect(piPtc.body.code).toBe('InvalidParams')

  const dshCodemode = await createAgent('deepseekharness', 'codemode')
  expect(dshCodemode.response.status).toBe(400)
  expect(dshCodemode.body.code).toBe('InvalidParams')
})

it('rejects toolsMode for runtimes that do not implement it', async () => {
  await createComputer()

  const rejected = await createAgent('claude', 'ptc')
  expect(rejected.response.status).toBe(400)
  expect(rejected.body.code).toBe('InvalidParams')
})

it('updates toolsMode independently of model selection and copies it', async () => {
  await createComputer()
  const created = await createAgent('deepseekharness', 'native')
  const agentId = created.body.id as number

  const updated = await rpc('agent/update', { id: agentId, toolsMode: 'ptc' })
  expect(updated.response.status).toBe(200)
  expect(updated.body.toolsMode).toBe('ptc')
  expect((await rpc('agent/get', { id: agentId })).body).toMatchObject({ toolsMode: 'ptc' })

  const cleared = await rpc('agent/update', { id: agentId, toolsMode: null })
  expect(cleared.body.toolsMode).toBeNull()

  const invalid = await rpc('agent/update', { id: agentId, toolsMode: 'both' })
  expect(invalid.response.status).toBe(400)
  expect(invalid.body.code).toBe('InvalidParams')

  const claude = await createAgent('claude')
  const claudeUpdate = await rpc('agent/update', {
    id: claude.body.id as number,
    toolsMode: 'native',
  })
  expect(claudeUpdate.response.status).toBe(400)
  expect(claudeUpdate.body.code).toBe('InvalidParams')
})

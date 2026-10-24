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
  root = mkdtempSync(join(tmpdir(), 'numeric-id-contract-'))
  target = await openTestDatabase('numeric_id_contract')
  database = target.database
  humanToken = await seedHumanSession(database, 'numeric-id-contract')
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

it('creates named product objects with Server-generated numeric IDs', async () => {
  const computer = await rpc('computer/create', { id: 'ignored', name: '  开发电脑  ' })
  expect(computer.response.status).toBe(200)
  expect(computer.body).toMatchObject({ computerId: 1 })
  expect((await rpc('computer/installConfig', { id: 1 })).body).toMatchObject({
    computerId: 1,
    // 地址跟随访问来源（这里就是测试监听地址），不再使用 publicUrl。
    serverUrl: baseUrl,
    daemonInstallConfig: expect.stringMatching(/^beecodeai_/),
  })

  const provider = await rpc('modelProvider/create', {
    id: 'ignored',
    name: '供应商',
    apiKey: 'test-key',
    anthropicUrl: 'https://anthropic.test',
    models: [{ id: 'model-a' }],
  })
  const repo = await rpc('repo/create', {
    teamId: 1,
    id: 'ignored',
    name: '代码库',
    repoType: 'git',
    gitUrl: 'git@example/repo.git',
  })
  const credential = await rpc('credential/create', {
    id: 'ignored',
    name: '凭证',
    scope: 'team',
    teamId: 1,
  })
  const agent = await rpc('agent/create', {
    id: 'ignored',
    name: '助手',
    computerId: 1,
    providerId: 1,
    runtimeType: 'claude',
    modelId: 'model-a',
    modelApi: 'anthropic.messages',
    reasoningEffort: null,
  })
  const team = await rpc('team/create', { name: '团队' })

  for (const result of [provider, credential, agent, repo, team])
    expect(result.response.status).toBe(200)
  expect(provider.body.id).toBe(1)
  expect(credential.body.id).toBe(1)
  expect(agent.body.id).toBe(1)
  expect(repo.body.id).toBe(1)
  expect(team.body.id).toBeGreaterThan(0)
  expect((await rpc('computer/get', { id: 1 })).body).toMatchObject({ id: 1, name: '开发电脑' })
  expect((await rpc('agent/get', { id: 1 })).body).toMatchObject({
    id: 1,
    name: '助手',
    computerId: 1,
    providerId: 1,
  })
  expect((await rpc('repo/get', { id: 1 })).body).toMatchObject({ id: 1, name: '代码库' })
})

it('enforces trimmed non-empty names and same-table case-insensitive uniqueness', async () => {
  const repo = await rpc('repo/create', {
    teamId: 1,
    name: 'Unique-name repo',
    repoType: 'git',
    gitUrl: 'git@example.com:unique-name.git',
  })
  expect(
    (await rpc('credential/create', { name: '  Main  ', scope: 'team', teamId: 1 })).response
      .status,
  ).toBe(200)
  const duplicate = await rpc('credential/create', { name: 'main', scope: 'team', teamId: 1 })
  expect(duplicate.response.status).toBe(409)
  expect(duplicate.body.code).toBe('ObjectAlreadyExists')
  const blank = await rpc('credential/create', { name: ' \n\t ', scope: 'team', teamId: 1 })
  expect(blank.response.status).toBe(400)
  expect(blank.body.code).toBe('InvalidParams')
  expect((await rpc('credential/get', { id: 1 })).body).toMatchObject({ name: 'Main' })
})

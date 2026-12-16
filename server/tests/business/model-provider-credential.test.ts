import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let base: string
let tokenA: string
let tokenB: string
let userA: number
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'model-provider-credential-'))
  target = await openTestDatabase('model_provider_credential')
  db = target.database
  tokenA = await seedHumanSession(db, 'mp-cred-a')
  tokenB = await seedHumanSession(db, 'mp-cred-b')
  const users = await target.client.query<{ id: number }>('SELECT "id" FROM "users" ORDER BY "id"')
  userA = Number(users.rows[0]?.id)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$$C$$,$2,1,1)',
    [userA, computerTokenHash(computerToken)],
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo$$,$$git$$,$$https://example.test/repo.git$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Worker$$,1,$$claude$$,1,1),(2,$$Other$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","createdAt","updatedAt") VALUES (1,1,$$Task$$,$$open$$,$$[1]$$::jsonb,1,1,$$discussing$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1)',
  )
  await encryptSeededSecrets(db.orm)
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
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
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function agentRpc(method: string, params: unknown, sessionId = 1) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function createProvider(name = '智谱 GLM') {
  const created = await rpc(
    'modelProvider/create',
    {
      name,
      apiKey: 'sk-provider-test',
      anthropicUrl: 'https://anthropic.example.test',
      openaiUrl: 'https://openai.example.test/v1',
      isSupportResponsesApi: true,
      models: [{ id: 'm1' }, { id: 'm2' }],
    },
    tokenA,
  )
  expect(created.response.status).toBe(200)
  return Number(created.body.id)
}

describe('model provider temporary credential', () => {
  it('creates a task temporary credential snapshot from a model provider', async () => {
    const providerId = await createProvider('智谱 GLM (anthropic)')
    const created = await rpc(
      'credential/createTemporaryFromModelProvider',
      { taskId: 1, modelProviderId: providerId },
      tokenA,
    )
    expect(created.response.status).toBe(200)
    const credentialId = Number(created.body.credentialId)
    expect(created.body.name).toBe('模型配置 · 智谱 GLM (anthropic)')
    const row = await target.one<{ taskId: number; ownerUserId: number | null; name: string }>(
      'SELECT "taskId","ownerUserId","name" FROM "credentials" WHERE "id"=$1',
      [credentialId],
    )
    expect(Number(row?.taskId)).toBe(1)
    expect(row?.ownerUserId).toBeNull()
    const taskRow = await target.one<{ credentialIds: number[] }>(
      'SELECT "credentialIds" FROM "tasks" WHERE "id"=1',
    )
    expect((taskRow?.credentialIds ?? []).map(Number)).toContain(credentialId)

    const revealed = await rpc('credential/reveal', { id: credentialId }, tokenA)
    expect(revealed.response.status).toBe(200)
    expect(revealed.body.envText).toContain('OPENAI_API_KEY=sk-provider-test')
    expect(revealed.body.envText).toContain('OPENAI_BASE_URL=https://openai.example.test/v1')
    expect(revealed.body.envText).toContain('ANTHROPIC_AUTH_TOKEN=sk-provider-test')
    expect(revealed.body.envText).toContain('ANTHROPIC_BASE_URL=https://anthropic.example.test')
    const files = revealed.body.files as Array<{ name: string; content: string }>
    const configFile = files.find((file) => file.name === 'model-config.json')
    expect(configFile).toBeTruthy()
    const config = JSON.parse(configFile!.content) as Record<string, any>
    expect(config).toMatchObject({
      providerId,
      name: '智谱 GLM (anthropic)',
      models: ['m1', 'm2'],
    })
    expect(config.modelApis).toEqual(['anthropic.messages', 'openai.chat', 'openai.responses'])
    expect(configFile!.content).not.toContain('sk-provider-test')
  })

  it('keeps provider metadata readable for ordinary agents but blocks reveal/create/update and temp creation', async () => {
    const providerId = await createProvider()
    const list = await agentRpc('modelProvider/list', {})
    expect(list.response.status).toBe(200)
    expect(JSON.stringify(list.body)).not.toContain('sk-provider-test')
    const detail = await agentRpc('modelProvider/get', { id: providerId })
    expect(detail.response.status).toBe(200)
    expect(detail.body.hasApiKey).toBe(true)
    expect(detail.body).not.toHaveProperty('apiKey')

    for (const [method, params] of [
      ['modelProvider/reveal', { id: providerId }],
      [
        'modelProvider/create',
        {
          name: 'Blocked',
          apiKey: 'x',
          openaiUrl: 'https://blocked.example.test/v1',
          models: [{ id: 'm' }],
        },
      ],
      ['modelProvider/update', { id: providerId, name: 'Blocked' }],
      ['credential/createTemporaryFromModelProvider', { taskId: 1, modelProviderId: providerId }],
    ] as const) {
      const denied = await agentRpc(method, params)
      expect(denied.response.status, method).toBe(403)
      expect(denied.body.code, method).toBe('PermissionDenied')
    }
  })

  it('stops ordinary agents from switching agent model config while keeping non-model updates', async () => {
    const providerA = await createProvider('Provider A')
    const providerB = await createProvider('Provider B')
    await target.client.query(
      'UPDATE "agents" SET "providerId"=$1, "modelId"=$$m1$$, "modelApi"=$$anthropic.messages$$ WHERE "id"=1',
      [providerA],
    )

    const switched = await agentRpc('agent/update', {
      id: 1,
      providerId: providerB,
      modelId: 'm1',
      modelApi: 'anthropic.messages',
    })
    expect(switched.response.status).toBe(403)
    expect(switched.body.code).toBe('PermissionDenied')

    const renamed = await agentRpc('agent/update', { id: 1, name: 'Renamed' })
    expect(renamed.response.status).toBe(200)

    const createdOther = await agentRpc('agent/create', {
      name: 'Other model agent',
      computerId: 1,
      runtimeType: 'claude',
      providerId: providerB,
      modelId: 'm1',
      modelApi: 'anthropic.messages',
    })
    expect(createdOther.response.status).toBe(403)

    const createdSame = await agentRpc('agent/create', {
      name: 'Same model agent',
      computerId: 1,
      runtimeType: 'claude',
      providerId: providerA,
      modelId: 'm1',
      modelApi: 'anthropic.messages',
    })
    expect(createdSame.response.status).toBe(200)
  })

  it('does not let another user create a temporary credential from someone else’s model provider', async () => {
    const providerId = await createProvider()
    const denied = await rpc(
      'credential/createTemporaryFromModelProvider',
      { taskId: 1, modelProviderId: providerId },
      tokenB,
    )
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const missing = await rpc(
      'credential/createTemporaryFromModelProvider',
      { taskId: 1, modelProviderId: 9999 },
      tokenA,
    )
    expect(missing.response.status).toBe(404)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { agents, computers, users } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let server: Server
let base: string
let deps: ServerDependencies
let token: string
let agentId = 0
let secondUserId = 0

function expectNoAgentIdsKey(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) expectNoAgentIdsKey(item)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      expect(key).not.toBe('agentIds')
      expectNoAgentIdsKey(item)
    }
  }
}

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'repo-membership-http-'))
  target = await openTestDatabase('repo_membership_http')
  token = await seedHumanSession(target.database, 'repo-membership-http')
  const [computer] = await target.database.orm
    .insert(computers)
    .values({ ownerUserId: 1, name: 'HTTP Computer', createdAt: 1, updatedAt: 1 })
    .returning({ id: computers.id })
  const [agent] = await target.database.orm
    .insert(agents)
    .values({
      computerId: computer?.id ?? 0,
      name: 'HTTP Agent',
      description: '',
      runtimeType: 'claude',
      builtinModel: '',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: agents.id })
  agentId = agent?.id ?? 0
  const [secondUser] = await target.database.orm
    .insert(users)
    .values({
      email: 'second@example.test',
      displayName: 'Second',
      status: 'active',
      passwordHash: 'hash',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: users.id })
  secondUserId = secondUser?.id ?? 0
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

describe('BASE-02 repo membership over real HTTP', () => {
  it('serves owner + members + agents and real HTTP status for conflicts', async () => {
    const created = await rpc('repo/create', {
      name: 'http-repo',
      repoType: 'git',
      gitUrl: 'git@example/http-repo.git',
      ownerUserId: 999999, // 注入被忽略
    })
    expect(created.status).toBe(200)
    expect(created.body.ownerUserId).toBe(1)
    expect(created.body.members).toEqual([])
    expect(created.body.agents).toEqual([])
    expectNoAgentIdsKey(created.body)
    const repoId = created.body.id as number

    expect((await rpc('repo/addMember', { repoId, userId: secondUserId })).status).toBe(200)
    const duplicate = await rpc('repo/addMember', { repoId, userId: secondUserId })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.code).toBe('ObjectAlreadyExists')
    const missingUser = await rpc('repo/addMember', { repoId, userId: 999999 })
    expect(missingUser.status).toBe(404)
    expect(missingUser.body.code).toBe('ObjectNotFound')

    expect((await rpc('repo/addAgent', { repoId, agentId })).body).toMatchObject({
      added: true,
    })
    expect((await rpc('repo/addAgent', { repoId, agentId })).body).toMatchObject({
      added: false,
    })

    const detail = await rpc('repo/get', { id: repoId })
    expect(detail.status).toBe(200)
    expect((detail.body.members as unknown[]).length).toBe(1)
    expect((detail.body.agents as Record<string, unknown>[])[0]).toMatchObject({
      agentId,
      status: 'active',
    })
    expectNoAgentIdsKey(detail.body)

    const list = await rpc('repo/list')
    const item = (list.body.items as Record<string, unknown>[]).find((row) => row.id === repoId)
    expect(item?.humanMemberCount).toBe(1)
    expect(item?.agentCount).toBe(1)
    expectNoAgentIdsKey(list.body)
  })
})

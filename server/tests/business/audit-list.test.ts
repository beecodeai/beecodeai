import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { AUDITED_METHODS } from '../../src/audit.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { auditEvents } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const SUPER_COMPUTER_TOKEN = `1.${Buffer.alloc(32, 0xa1).toString('base64url')}`
const MEMBER_COMPUTER_TOKEN = `2.${Buffer.alloc(32, 0xa2).toString('base64url')}`

let root = ''
let target: OpenTestDatabase
let server: Server
let base = ''
let superToken = ''
let memberToken = ''
let superId = 0
let memberId = 0

async function userIdByLabel(label: string): Promise<number> {
  const row = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    [`${label}-%`],
  )
  if (!row) throw new Error(`missing user ${label}`)
  return Number(row.id)
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'audit-list-'))
  target = await openTestDatabase('audit_list')
  superToken = await seedHumanSession(target.database, 'audit-super', { isSuperAdmin: true })
  memberToken = await seedHumanSession(target.database, 'audit-member', { isSuperAdmin: false })
  superId = await userIdByLabel('audit-super')
  memberId = await userIdByLabel('audit-member')
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","teamId","createdAt","updatedAt") VALUES (1,$1,$2,(SELECT "id" FROM "teams" WHERE "ownerUserId"=$3 AND "name" LIKE \'personal-%\' ORDER BY "id" LIMIT 1),1,1),(2,$4,$2,(SELECT "id" FROM "teams" WHERE "ownerUserId"=$5 AND "name" LIKE \'personal-%\' ORDER BY "id" LIMIT 1),1,1)',
    ['Super Repo', 'git', superId, 'Member Repo', memberId],
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1),(2,$4,$5,$6,1,1)',
    [
      superId,
      'Super Computer',
      computerTokenHash(SUPER_COMPUTER_TOKEN),
      memberId,
      'Member Computer',
      computerTokenHash(MEMBER_COMPUTER_TOKEN),
    ],
  )
  await target.client.query(
    'INSERT INTO "agents" ("id","computerId","name","runtimeType","createdAt","updatedAt") VALUES (1,1,$1,$3,1,1),(2,2,$2,$3,1,1)',
    ['Super Agent', 'Member Agent', 'claude'],
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","ownerUserId","createdAt","updatedAt") VALUES (1,1,$1,$3,$4,1,1),(2,2,$2,$3,$5,1,1)',
    ['Super Task', 'Member Task', 'open', superId, memberId],
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$1,1,1),(2,2,2,2,$1,1,1)',
    ['active'],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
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
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}, token = superToken) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(computer: string, sessionId: number, method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computer}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function auditRow(
  overrides: Partial<typeof auditEvents.$inferInsert> = {},
): typeof auditEvents.$inferInsert {
  return {
    createdAt: 100,
    actorType: 'user',
    actorUserId: memberId,
    action: 'repo/update',
    targetType: 'repo',
    targetId: '1',
    targetName: 'R',
    outcome: 'success',
    ...overrides,
  }
}

async function seedRows(rows: Array<typeof auditEvents.$inferInsert>) {
  return target.database.orm
    .insert(auditEvents)
    .values(rows)
    .returning({ id: auditEvents.id, createdAt: auditEvents.createdAt })
}

async function rowsByAction(action: string) {
  return target.query<{
    id: number
    action: string
    targetType: string
    targetId: string | null
    after: unknown
  }>(
    'SELECT "id","action","targetType","targetId","after" FROM "auditEvents" WHERE "action"=$1 ORDER BY "id"',
    [action],
  )
}

function items(res: { body: Record<string, unknown> }): Array<Record<string, unknown>> {
  return res.body.items as Array<Record<string, unknown>>
}

describe('audit/list', () => {
  it('classifies audit/list as not failure-audited', () => {
    expect(AUDITED_METHODS.get('audit/list')?.failureAudited).toBe(false)
  })

  it('filters by actor, action, target, outcome and time range', async () => {
    await seedRows([
      auditRow({
        createdAt: 100,
        actorUserId: memberId,
        action: 'repo/update',
        targetType: 'repo',
        targetId: '1',
        outcome: 'success',
      }),
      auditRow({
        createdAt: 200,
        actorType: 'agent',
        actorUserId: superId,
        actorAgentId: 1,
        action: 'agent/update',
        targetType: 'agent',
        targetId: '1',
        outcome: 'failure',
        errorCode: 'PermissionDenied',
      }),
      auditRow({
        createdAt: 300,
        actorUserId: superId,
        action: 'repo/create',
        targetType: 'repo',
        targetId: '2',
        outcome: 'success',
      }),
    ])
    expect(items(await rpc('audit/list', { actorUserId: memberId }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { actorAgentId: 1 }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { action: 'repo/update' }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { targetType: 'repo' }))).toHaveLength(2)
    expect(items(await rpc('audit/list', { targetType: 'repo', targetId: '2' }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { outcome: 'failure' }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { from: 200, to: 300 }))).toHaveLength(1)
    expect(items(await rpc('audit/list', { to: 200 }))).toHaveLength(1)
  })

  it('pages with createdAt,id keyset without duplicates or gaps', async () => {
    const seeded = await seedRows([
      auditRow({ createdAt: 100, action: 'repo/update', targetId: 'a' }),
      auditRow({ createdAt: 100, action: 'repo/update', targetId: 'b' }),
      auditRow({ createdAt: 100, action: 'repo/update', targetId: 'c' }),
      auditRow({ createdAt: 90, action: 'repo/update', targetId: 'd' }),
      auditRow({ createdAt: 80, action: 'repo/update', targetId: 'e' }),
    ])
    const expected = [...seeded]
      .sort((left, right) => right.createdAt - left.createdAt || right.id - left.id)
      .map((row) => row.id)
    const seen: number[] = []
    let cursor: string | undefined
    for (let page = 0; page < 4; page += 1) {
      const res = await rpc('audit/list', {
        action: 'repo/update',
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      })
      expect(res.response.status).toBe(200)
      seen.push(...items(res).map((item) => item.id as number))
      cursor = (res.body.nextCursor as string | null) ?? undefined
      if (cursor === undefined) break
    }
    expect(seen).toEqual(expected)
    expect(new Set(seen).size).toBe(seen.length)
  })

  it('returns total only on the first page and null when paginating', async () => {
    await seedRows(
      [100, 101, 102, 103, 104].map((createdAt) =>
        auditRow({ createdAt, action: 'repo/update', targetId: String(createdAt) }),
      ),
    )
    const first = await rpc('audit/list', { action: 'repo/update', limit: 2 })
    expect(first.body.total).toBe(5)
    const second = await rpc('audit/list', {
      action: 'repo/update',
      limit: 2,
      cursor: first.body.nextCursor as string,
    })
    expect(second.body.total).toBeNull()
  })

  it('rejects limit outside 1..200', async () => {
    expect((await rpc('audit/list', { limit: 0 })).response.status).toBe(400)
    expect((await rpc('audit/list', { limit: 201 })).response.status).toBe(400)
    expect((await rpc('audit/list', { limit: 200 })).response.status).toBe(200)
  })

  it('ignores unknown filter fields like sourceIp', async () => {
    const res = await rpc('audit/list', { sourceIp: '203.0.113.9' })
    expect(res.response.status).toBe(200)
    expect(Array.isArray(res.body.items)).toBe(true)
  })

  it('records a first-page query even when the result is empty', async () => {
    const res = await rpc('audit/list', { action: 'nothing/here' })
    expect(res.response.status).toBe(200)
    expect(res.body).toMatchObject({ items: [], total: 0, hasMore: false, nextCursor: null })
    const rows = await rowsByAction('audit/list')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'audit/list',
      targetType: 'audit',
      targetId: null,
      after: { action: 'nothing/here' },
    })
  })

  it('does not record paginated queries', async () => {
    await seedRows(
      [1, 2, 3].map((createdAt) =>
        auditRow({ createdAt, action: 'repo/update', targetId: String(createdAt) }),
      ),
    )
    const first = await rpc('audit/list', { action: 'repo/update', limit: 1 })
    await rpc('audit/list', {
      action: 'repo/update',
      limit: 1,
      cursor: first.body.nextCursor as string,
    })
    expect(await rowsByAction('audit/list')).toHaveLength(1)
  })

  // 授权不变量：审计超管判定对两条凭证路径都生效（超管授权单一真源在 handler）。
  // 变异：删除/取反 audit-routes.ts 的超管判定，本用例转红。
  it('enforces superadmin on both credential paths (human/agent × superadmin/member)', async () => {
    // 非超管：Human 与 Agent 都必须 403，且不落失败审计行。
    const memberHuman = await rpc('audit/list', {}, memberToken)
    expect(memberHuman.response.status).toBe(403)
    expect(memberHuman.body.code).toBe('PermissionDenied')
    const memberAgent = await agentRpc(MEMBER_COMPUTER_TOKEN, 2, 'audit/list', {})
    expect(memberAgent.response.status).toBe(403)
    expect(await rowsByAction('audit/list')).toHaveLength(0)

    // 超管 owner 的普通 Agent 不继承超管：同样 403（Boss 221514/221528）。
    const unprivilegedSuperAgent = await agentRpc(SUPER_COMPUTER_TOKEN, 1, 'audit/list', {})
    expect(unprivilegedSuperAgent.response.status).toBe(403)

    // 超管 Human 与「特权执行者」Agent 才 200，各留一条成功审计行。
    const superHuman = await rpc('audit/list', {})
    expect(superHuman.response.status).toBe(200)
    await target.client.query(
      `UPDATE "tasks" SET "privilegedMode"=true,"executorAgentId"=1,"agentIds"='[1]'::jsonb WHERE "id"=1`,
    )
    const superAgent = await agentRpc(SUPER_COMPUTER_TOKEN, 1, 'audit/list', {})
    expect(superAgent.response.status).toBe(200)
    const rows = await rowsByAction('audit/list')
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.after)).toEqual([{}, {}])
  })
})

describe('audit/methods', () => {
  it('returns the audited catalog to a superadmin with display order and sorted target types', async () => {
    const res = await rpc('audit/methods', {})
    expect(res.response.status).toBe(200)
    const actions = res.body.actions as Array<{
      method: string
      domain: string
      targetType: string
    }>
    const targetTypes = res.body.targetTypes as string[]
    expect(actions.length).toBeGreaterThan(0)
    expect([...new Set(actions.map((entry) => entry.domain))]).toEqual([
      'account',
      'device',
      'repo',
      'credential',
      'system',
    ])
    expect(targetTypes).toEqual([...targetTypes].sort((left, right) => left.localeCompare(right)))
    expect(new Set(targetTypes).size).toBe(targetTypes.length)
    expect(actions.find((entry) => entry.method === 'repo/create')?.targetType).toBe('repo')
    // 只含 audited：excluded 的 audit/methods 自身不在目录里
    expect(actions.some((entry) => entry.method === 'audit/methods')).toBe(false)
  })

  // 授权不变量：audit/methods 与 audit/list 同一超管判据；目录查询 excluded，不落审计。
  // 变异：删除/取反 audit-routes.ts 的超管判定，本用例转红。
  it('enforces superadmin on both credential paths (human/agent × superadmin/member)', async () => {
    const memberHuman = await rpc('audit/methods', {}, memberToken)
    expect(memberHuman.response.status).toBe(403)
    expect(memberHuman.body.code).toBe('PermissionDenied')
    const memberAgent = await agentRpc(MEMBER_COMPUTER_TOKEN, 2, 'audit/methods', {})
    expect(memberAgent.response.status).toBe(403)
    // 超管 owner 的普通 Agent 不继承超管（Boss 221514/221528）。
    const unprivilegedSuperAgent = await agentRpc(SUPER_COMPUTER_TOKEN, 1, 'audit/methods', {})
    expect(unprivilegedSuperAgent.response.status).toBe(403)

    const superHuman = await rpc('audit/methods', {})
    expect(superHuman.response.status).toBe(200)
    await target.client.query(
      `UPDATE "tasks" SET "privilegedMode"=true,"executorAgentId"=1,"agentIds"='[1]'::jsonb WHERE "id"=1`,
    )
    const superAgent = await agentRpc(SUPER_COMPUTER_TOKEN, 1, 'audit/methods', {})
    expect(superAgent.response.status).toBe(200)

    expect(await rowsByAction('audit/methods')).toHaveLength(0)
  })
})

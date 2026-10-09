/**
 * 任务凭证：create 播种本库自动授权 / 仅 human 可显式设置 /
 * update 只清任务临时凭证 / getCredentials 展示与失效标记。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

let root: string
let base: string
let db: ServerDatabase
let server: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'task-credentials-'))
  target = await openTestDatabase('task_credentials')
  db = target.database
  humanToken = await seedHumanSession(target.database, 'taskcred', { isSuperAdmin: true })
  const owner = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" ORDER BY "id" DESC LIMIT 1',
  )
  const ownerId = Number(owner?.id)
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","computerToken","createdAt","updatedAt") VALUES (1,$1,$2,$3,1,1)`,
    [ownerId, 'C', computerToken],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$1,1,$2,1,1)`,
    ['A', 'claude'],
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","ownerUserId","createdAt","updatedAt") VALUES (1,$1,$2,$3,$4,1,1),(2,$5,$2,$6,$4,1,1)`,
    [
      'Repo1',
      'git',
      'https://github.com/acme/r1.git',
      ownerId,
      'Repo2',
      'https://github.com/acme/r2.git',
    ],
  )
  await target.client.query(
    `INSERT INTO "repos" ("id","name","repoType","gitUrl","ownerUserId","deletedAt","createdAt","updatedAt") VALUES (3,$1,$2,$3,$4,1,1,1)`,
    ['Repo3', 'git', 'https://github.com/acme/r3.git', ownerId],
  )
  await target.client.query(
    `INSERT INTO "credentials" ("id","name","description","instructions","envText","ownerUserId","repoId","taskId","deletedAt","createdAt","updatedAt") VALUES
      (10,'auto10','','','A=1',NULL,1,NULL,NULL,1,1),
      (11,'auto11','','','B=1',NULL,2,NULL,NULL,1,1),
      (12,'shared12','','','C=1',NULL,2,NULL,NULL,1,1),
      (13,'personal13','','','D=1',$1,NULL,NULL,NULL,1,1),
      (14,'temp14','','','',NULL,NULL,1,NULL,1,1),
      (15,'gone15','','','',NULL,1,NULL,1,1,1),
      (16,'frozen16','','','',NULL,3,NULL,NULL,1,1)`,
    [ownerId],
  )
  await target.client.query(
    `INSERT INTO "credentialRepos" ("credentialId","repoId","autoMaterialize","createdAt","updatedAt") VALUES (10,1,true,1,1),(11,1,true,1,1),(12,1,false,1,1),(16,1,false,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (14,$1,$2,$3,$4,1,1)`,
    ['secret.pem', 'temp-canary', 'utf8', 11],
  )
  await target.client.query(
    `INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","pausedAgentIds","executorAgentId","reviewerAgentId","lastEventId","relatedIds","createdAt","updatedAt","closedAt","isRecurring","recurrenceRule","dtstart","lastTriggeredAt","recurringAgentIds","nextRunAt","workflowStage","privilegedMode","credentialIds","referencedRepoIds","autoFollowUpEnabled","autoFollowUpLastActivityAt") VALUES
      (1,1,'T1','','open','[1]'::jsonb,'[]'::jsonb,1,NULL,3,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[]'::jsonb,false,NULL),
      (2,1,'T2','','open','[]'::jsonb,'[]'::jsonb,NULL,NULL,1,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[]'::jsonb,false,NULL),
      (3,1,'T3','','closed','[]'::jsonb,'[]'::jsonb,NULL,NULL,1,'[]'::jsonb,1,1,1,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[]'::jsonb,false,NULL)`,
  )
  await target.client.query(
    `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$1,1,1)`,
    ['active'],
  )
  await target.client.query(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","createdAt","content") VALUES (100,1,$1,$2,$3,1,$4)`,
    ['comment', ownerId, 'user', '去开个任务'],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + String(address.port)
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(
  method: string,
  params: unknown,
  options: { as?: 'user' | 'agent'; sessionId?: number } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (options.as === 'agent') {
    headers.authorization = 'Computer ' + computerToken
    headers['x-beecodeai-caller-session-id'] = String(options.sessionId ?? 1)
  } else {
    headers.authorization = 'Bearer ' + humanToken
  }
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, any> }
}

async function taskCredentialIds(id: number): Promise<number[]> {
  const row = await target.one<{ credentialIds: number[] }>(
    'SELECT "credentialIds" FROM "tasks" WHERE "id"=$1',
    [id],
  )
  return row?.credentialIds ?? []
}

async function setTaskCredentialIds(id: number, ids: number[]): Promise<void> {
  await target.client.query('UPDATE "tasks" SET "credentialIds"=$2::jsonb WHERE "id"=$1', [
    id,
    JSON.stringify(ids),
  ])
}

async function credentialRow(id: number) {
  return target.one<{ envText: string; deletedAt: number | null }>(
    'SELECT "envText","deletedAt" FROM "credentials" WHERE "id"=$1',
    [id],
  )
}

async function credentialFileContent(id: number) {
  return target.one<{ content: string }>(
    'SELECT "content" FROM "credentialFiles" WHERE "credentialId"=$1',
    [id],
  )
}

describe('task credentials', () => {
  it('seeds the repo auto set when credentialIds is omitted', async () => {
    const { response, body } = await rpc('task/create', { repoId: 1, title: 'seeded' })
    expect(response.status).toBe(200)
    expect(await taskCredentialIds(Number(body.id))).toEqual([10, 11])
  })

  it('honors an explicit credentialIds set (empty stays empty)', async () => {
    const empty = await rpc('task/create', { repoId: 1, title: 'empty', credentialIds: [] })
    expect(empty.response.status).toBe(200)
    expect(await taskCredentialIds(Number(empty.body.id))).toEqual([])

    const subset = await rpc('task/create', {
      repoId: 1,
      title: 'subset',
      credentialIds: [12, 13],
    })
    expect(subset.response.status).toBe(200)
    expect(await taskCredentialIds(Number(subset.body.id))).toEqual([12, 13])
  })

  it('lets agents create tasks but not set credentialIds (auto seeding still applies)', async () => {
    const rejected = await rpc(
      'task/create',
      { repoId: 1, title: 'agent-set', sourceEventId: 100, credentialIds: [13] },
      { as: 'agent', sessionId: 1 },
    )
    expect(rejected.response.status).toBe(403)
    expect(rejected.body.code).toBe('PermissionDenied')

    const seeded = await rpc(
      'task/create',
      { repoId: 1, title: 'agent-seed', sourceEventId: 100 },
      { as: 'agent', sessionId: 1 },
    )
    expect(seeded.response.status).toBe(200)
    expect(await taskCredentialIds(Number(seeded.body.id))).toEqual([10, 11])
  })

  it('clears only removed task-scoped credentials and keeps repo/personal ones', async () => {
    await setTaskCredentialIds(1, [13, 14])
    const removedTemp = await rpc('task/update', { id: 1, credentialIds: [13] })
    expect(removedTemp.response.status).toBe(200)
    expect(await taskCredentialIds(1)).toEqual([13])
    expect(Number((await credentialRow(14))?.deletedAt)).toBeGreaterThan(0)
    expect((await credentialRow(14))?.envText).toBe('')
    expect((await credentialFileContent(14))?.content).toBe('')
    expect((await credentialRow(13))?.deletedAt).toBeNull()

    const removedPersonal = await rpc('task/update', { id: 1, credentialIds: [] })
    expect(removedPersonal.response.status).toBe(200)
    expect(await taskCredentialIds(1)).toEqual([])
    expect((await credentialRow(13))?.deletedAt).toBeNull()
  })

  it('rejects credentialIds changes on a closed task', async () => {
    const { response, body } = await rpc('task/update', { id: 3, credentialIds: [] })
    expect(response.status).toBe(400)
    expect(body.code).toBe('InvalidParams')
  })

  it('returns name/source/available and skips deleted credentials', async () => {
    await setTaskCredentialIds(1, [10, 11, 12, 13, 14, 15, 16])
    const { response, body } = await rpc('task/getCredentials', { id: 1 })
    expect(response.status).toBe(200)
    const items = body.items as Array<{
      id: number
      source: string
      available: boolean
      ownerRepoName: string | null
    }>
    const byId = new Map(items.map((item) => [item.id, item]))
    expect(byId.get(10)).toMatchObject({ source: 'auto', available: true })
    expect(byId.get(11)).toMatchObject({ source: 'auto', available: true })
    expect(byId.get(12)).toMatchObject({
      source: 'repo',
      available: true,
      ownerRepoName: 'Repo2',
    })
    expect(byId.get(13)).toMatchObject({ source: 'personal', available: true })
    expect(byId.get(14)).toMatchObject({ source: 'task', available: true })
    expect(byId.get(16)).toMatchObject({ ownerRepoName: 'Repo3', available: false })
    expect(byId.has(15)).toBe(false)
  })
})

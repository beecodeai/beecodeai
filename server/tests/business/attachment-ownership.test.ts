import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let tokenA: string
let tokenB: string
let superToken: string
let userA: number
let userB: number

const ATTACHMENT_MAX = 25 * 1024 * 1024

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'attachment-ownership-'))
  target = await openTestDatabase('attachment_ownership')
  tokenA = await seedHumanSession(target.database, 'attachment-a')
  tokenB = await seedHumanSession(target.database, 'attachment-b')
  superToken = await seedHumanSession(target.database, 'attachment-super', { isSuperAdmin: true })
  const users = await target.client.query('SELECT "id" FROM "users" ORDER BY "id"')
  userA = Number(users.rows[0]?.id)
  userB = Number(users.rows[1]?.id)
  deps = createServerDependencies(target.database, {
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

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function formFor(filename = 'shot.png', bytes = [1, 2, 3], taskId?: number) {
  const form = new FormData()
  form.set('file', new File([new Uint8Array(bytes)], filename, { type: 'image/png' }))
  if (taskId !== undefined) form.set('taskId', String(taskId))
  return form
}

function upload(form: FormData, headers: Record<string, string>) {
  return fetch(`${base}/api/attachment/upload`, { method: 'POST', headers, body: form })
}

async function uploadOrphan(token: string) {
  const response = await upload(formFor(), humanHeaders(token))
  expect(response.status).toBe(200)
  return (await response.json()) as { id: string; attachmentRef: string }
}

function rawRef(ref: string) {
  return ref.slice('mention://attachment/'.length)
}

function computerToken(id: number, byte: number) {
  return `${String(id)}.${Buffer.alloc(32, byte).toString('base64url')}`
}

async function insertComputer(ownerUserId: number, byte: number) {
  const row = await target.one<{ id: number }>(
    'INSERT INTO "computers" ("ownerUserId","name","createdAt","updatedAt") VALUES ($1,$2,1,1) RETURNING "id"',
    [ownerUserId, `Agent C ${byte}`],
  )
  const id = row?.id
  const token = computerToken(id as number, byte)
  await target.client.query('UPDATE "computers" SET "computerToken"=$1 WHERE "id"=$2', [token, id])
  await encryptSeededSecrets(target.database.orm)
  return { id: id as number, token }
}

async function insertSession(computerId: number) {
  const row = await target.one<{ id: number }>(
    'INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","createdAt","updatedAt") VALUES (1,1,$1,$2,$3,1,1) RETURNING "id"',
    [computerId, 'active', 'test'],
  )
  return row && (row.id as number)
}

function agentUpload(computer: { id: number; token: string }, sessionId: number) {
  return upload(formFor(), {
    authorization: `Computer ${computer.token}`,
    'x-beecodeai-caller-session-id': String(sessionId),
  })
}

function getBin(path: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/attachment/${path}`, { headers })
}

async function createdByUserId(attachmentId: string) {
  const row = await target.one<{ createdByUserId: number | string | null }>(
    'SELECT "createdByUserId" FROM "attachments" WHERE "id"=$1',
    [attachmentId],
  )
  if (row === undefined || row.createdByUserId === null) return null
  return Number(row.createdByUserId)
}

async function ensureRepo(token: string, name = 'Attachment repo') {
  const created = await rpc(
    'repo/create',
    { name, repoType: 'git', gitUrl: 'git@example/a.git' },
    token,
  )
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

describe('attachment ownership', () => {
  it('records createdByUserId for Human and Agent uploads', async () => {
    const human = await uploadOrphan(tokenA)
    expect(await createdByUserId(human.id)).toBe(userA)

    const computer = await insertComputer(userB, 0x31)
    const sessionId = await insertSession(computer.id)
    const response = await agentUpload(computer, sessionId)
    expect(response.status).toBe(200)
    const agent = (await response.json()) as { id: string }
    expect(await createdByUserId(agent.id)).toBe(userB)
  })

  it('lets only the creator or superadmin read an orphan attachment metadata', async () => {
    const orphan = await uploadOrphan(tokenA)

    expect((await rpc('attachment/get', { id: orphan.id }, tokenA)).response.status).toBe(200)
    expect((await rpc('attachment/get', { id: orphan.id }, superToken)).response.status).toBe(200)

    const denied = await rpc('attachment/get', { id: orphan.id }, tokenB)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    const missing = await rpc('attachment/get', { id: randomUUID() }, tokenB)
    expect(missing.response.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')
  })

  it('re-checks orphan ownership when consuming a signed human access token', async () => {
    const orphan = await uploadOrphan(tokenA)
    const ref = orphan.attachmentRef

    const ownPath = (await rpc('file/createAccessUrl', { ref }, tokenA)).body.accessPath as string
    expect((await fetch(base + ownPath)).status).toBe(200)

    const signedByOther = (await rpc('file/createAccessUrl', { ref }, tokenB)).body
      .accessPath as string
    const denied = await fetch(base + signedByOther)
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    const superPath = (await rpc('file/createAccessUrl', { ref }, superToken)).body
      .accessPath as string
    expect((await fetch(base + superPath)).status).toBe(200)
  })

  it('re-checks orphan ownership for the Computer token download path', async () => {
    const orphan = await uploadOrphan(tokenA)
    const path = rawRef(orphan.attachmentRef)

    const owned = await insertComputer(userA, 0x41)
    const other = await insertComputer(userB, 0x42)

    expect((await getBin(path, { authorization: `Computer ${owned.token}` })).status).toBe(200)
    const denied = await getBin(path, { authorization: `Computer ${other.token}` })
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')
  })

  it('rejects claiming another user orphan but allows the creator and superadmin', async () => {
    const repoId = await ensureRepo(tokenA)
    const orphan = await uploadOrphan(tokenA)
    const description = `[shared](${orphan.attachmentRef})`

    const before = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "tasks"')
    const denied = await rpc('task/create', { repoId, title: 'Hijack', description }, tokenB)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    const after = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "tasks"')
    expect(after?.n).toBe(before?.n)
    const row = await target.one<{ taskId: number | null }>(
      'SELECT "taskId" FROM "attachments" WHERE "id"=$1',
      [orphan.id],
    )
    expect(row?.taskId).toBeNull()

    const created = await rpc('task/create', { repoId, title: 'Owner', description }, tokenA)
    expect(created.response.status).toBe(200)
    const claimed = await target.one<{ taskId: number | null }>(
      'SELECT "taskId" FROM "attachments" WHERE "id"=$1',
      [orphan.id],
    )
    expect(claimed?.taskId).toBe(created.body.id)

    const second = await uploadOrphan(tokenA)
    const superCreated = await rpc(
      'task/create',
      { repoId, title: 'Super', description: `[shared](${second.attachmentRef})` },
      superToken,
    )
    expect(superCreated.response.status).toBe(200)
  })

  it('keeps first-wins and cross-task reference for attached attachments', async () => {
    const repoId = await ensureRepo(tokenA)
    await rpc('repo/addMember', { repoId, userId: userB }, tokenA)
    const first = (await rpc('task/create', { repoId, title: 'First' }, tokenA)).body
    const attached = await upload(
      formFor('owned.png', [4, 5, 6], first.id as number),
      humanHeaders(tokenA),
    )
    expect(attached.status).toBe(200)
    const attachment = (await attached.json()) as { id: string; attachmentRef: string }

    const second = await rpc(
      'task/create',
      { repoId, title: 'Second', description: `[ref](${attachment.attachmentRef})` },
      tokenB,
    )
    expect(second.response.status).toBe(200)
    const row = await target.one<{ taskId: number | null }>(
      'SELECT "taskId" FROM "attachments" WHERE "id"=$1',
      [attachment.id],
    )
    expect(row?.taskId).toBe(first.id)

    // 已挂附件读侧不变：他人也可读。
    expect((await rpc('attachment/get', { id: attachment.id }, tokenB)).response.status).toBe(200)
  })

  it('treats a legacy orphan with NULL creator as superadmin-only', async () => {
    const id = randomUUID()
    await target.client.query(
      'INSERT INTO "attachments" ("id","taskId","createdByUserId","filename","extension","sizeBytes","createdAt") VALUES ($1,NULL,NULL,$2,$3,$4,$5)',
      [id, 'legacy.bin', 'bin', 10, Date.now()],
    )
    expect((await rpc('attachment/get', { id }, tokenA)).response.status).toBe(403)
    expect((await rpc('attachment/get', { id }, superToken)).response.status).toBe(200)

    const repoId = await ensureRepo(tokenA)
    const legacyRef = `mention://attachment/20260101/${id}.bin`
    const denied = await rpc(
      'task/create',
      { repoId, title: 'Legacy', description: `[legacy](${legacyRef})` },
      tokenA,
    )
    expect(denied.response.status).toBe(403)
    const accepted = await rpc(
      'task/create',
      { repoId, title: 'Legacy ok', description: `[legacy](${legacyRef})` },
      superToken,
    )
    expect(accepted.response.status).toBe(200)
  })

  it('runs the size limit (413) before the orphan ownership check', async () => {
    const id = randomUUID()
    await target.client.query(
      'INSERT INTO "attachments" ("id","taskId","createdByUserId","filename","extension","sizeBytes","createdAt") VALUES ($1,NULL,$2,$3,$4,$5,$6)',
      [id, userA, 'big.bin', 'bin', ATTACHMENT_MAX + 1, Date.UTC(2026, 0, 1)],
    )
    const other = await insertComputer(userB, 0x51)
    const denied = await getBin(`20260101/${id}.bin`, {
      authorization: `Computer ${other.token}`,
    })
    expect(denied.status).toBe(413)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PayloadTooLarge')
  })
})

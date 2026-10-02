import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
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
let tokenC: string
let userA: number
let userB: number

const ATTACHMENT_MAX = 25 * 1024 * 1024

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'attachment-ownership-'))
  target = await openTestDatabase('attachment_ownership')
  tokenA = await seedHumanSession(target.database, 'attachment-a')
  tokenB = await seedHumanSession(target.database, 'attachment-b')
  superToken = await seedHumanSession(target.database, 'attachment-super', { isSuperAdmin: true })
  tokenC = await seedHumanSession(target.database, 'attachment-c')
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

async function insertSession(computerId: number, taskId = 1, agentId = 1) {
  const row = await target.one<{ id: number }>(
    'INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","desiredReason","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,1,1) RETURNING "id"',
    [taskId, agentId, computerId, 'active', 'test'],
  )
  return row && (row.id as number)
}

function agentUpload(computer: { id: number; token: string }, sessionId: number, taskId?: number) {
  return upload(formFor('shot.png', [1, 2, 3], taskId), {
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

  it('re-checks orphan ownership on both createAccessUrl and the signed GET', async () => {
    const orphan = await uploadOrphan(tokenA)
    const ref = orphan.attachmentRef

    const ownPath = (await rpc('file/createAccessUrl', { ref }, tokenA)).body.accessPath as string
    expect((await fetch(base + ownPath)).status).toBe(200)

    // 签发前先判归属：非创建者不再拿到票据
    const deniedSign = await rpc('file/createAccessUrl', { ref }, tokenB)
    expect(deniedSign.response.status).toBe(403)
    expect(deniedSign.body.code).toBe('PermissionDenied')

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

    // 已挂附件读侧：任务库成员可读；非成员 403（不再任何人可读）。
    expect((await rpc('attachment/get', { id: attachment.id }, tokenB)).response.status).toBe(200)
    expect((await rpc('attachment/get', { id: attachment.id }, tokenC)).response.status).toBe(403)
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

  it('gates an attached attachment by the task repo', async () => {
    const repoId = await ensureRepo(tokenB, 'B attached repo')
    const task = (await rpc('task/create', { repoId, title: 'B task' }, tokenB)).body as {
      id: number
    }
    // 由库成员 B 上传（不依赖 upload 缺口，43748 修好后本用例仍成立）
    const attached = (await (
      await upload(formFor('member.png', [9, 9, 9], task.id), humanHeaders(tokenB))
    ).json()) as { id: string; attachmentRef: string }

    // 库成员 B 可读；非成员 C 不可读；超管可读
    expect((await rpc('attachment/get', { id: attached.id }, tokenB)).response.status).toBe(200)
    const denied = await rpc('attachment/get', { id: attached.id }, tokenC)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    expect((await rpc('attachment/get', { id: attached.id }, superToken)).response.status).toBe(200)

    // createAccessUrl：非成员 403；成员 200 且带票据 GET 200
    expect(
      (await rpc('file/createAccessUrl', { ref: attached.attachmentRef }, tokenC)).response.status,
    ).toBe(403)
    const path = (await rpc('file/createAccessUrl', { ref: attached.attachmentRef }, tokenB)).body
      .accessPath as string
    expect((await fetch(base + path)).status).toBe(200)

    // Computer token 路径：B 的 Computer 可读，非成员 A 的 Computer 403
    const computerB = await insertComputer(userB, 0x61)
    const computerNonMember = await insertComputer(userA, 0x62)
    const raw = rawRef(attached.attachmentRef)
    expect((await getBin(raw, { authorization: `Computer ${computerB.token}` })).status).toBe(200)
    const computerDenied = await getBin(raw, {
      authorization: `Computer ${computerNonMember.token}`,
    })
    expect(computerDenied.status).toBe(403)
  })

  it('gates Workfile HTTP reads by Computer owner or sourceTask repo', async () => {
    const repoB = await ensureRepo(tokenB, 'WF HTTP B repo')
    const sourceTask = (await rpc('task/create', { repoId: repoB, title: 'WF source' }, tokenB))
      .body as { id: number }
    const computerB = await insertComputer(userB, 0x81)
    const computerNonMember = await insertComputer(userA, 0x82)
    const stored = await target.one<{ id: number }>(
      'INSERT INTO "workfiles" ("computerId","sourceTaskId","sourceAgentId","canonicalPath","filename","extension","createdAt") VALUES ($1,$2,1,$3,$4,$5,$6) RETURNING "id"',
      [computerB.id, sourceTask.id, '/work/fixture.md', 'fixture.md', 'md', Date.now()],
    )
    const ref = `mention://workfile/${computerB.id}/${stored!.id}.md`

    // 非成员 createAccessUrl 403；成员/owner 200
    expect((await rpc('file/createAccessUrl', { ref }, tokenA)).response.status).toBe(403)
    expect((await rpc('file/createAccessUrl', { ref }, tokenB)).response.status).toBe(200)

    // 投影为 A 签名后，A 的带票据 GET 仍 403（HTTP 入口按真实请求解析 actor，而非直测传 actor）
    const repoA = await ensureRepo(tokenA, 'WF HTTP A repo')
    const created = await rpc(
      'task/create',
      { repoId: repoA, title: 'WF ref', description: `[wf](${ref})` },
      tokenA,
    )
    expect(created.response.status).toBe(200)
    const projected = await rpc('task/get', { id: created.body.id as number }, tokenA)
    const path = ((projected.body.fileAccessPaths ?? {}) as Record<string, string>)[ref]
    expect(typeof path).toBe('string')
    const deniedSigned = await fetch(base + path)
    expect(deniedSigned.status).toBe(403)
    expect(((await deniedSigned.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    // 非成员 Computer token GET 403（owner 正向见 workfile.test.ts / daemon-ingress）
    const raw = ref.slice('mention://workfile/'.length)
    const deniedComputer = await fetch(`${base}/api/workfile/${raw}`, {
      headers: { authorization: `Computer ${computerNonMember.token}` },
    })
    expect(deniedComputer.status).toBe(403)
    expect(((await deniedComputer.json()) as Record<string, unknown>).code).toBe('PermissionDenied')
  })

  it('rechecks attachment ownership when a ticket is used after the reader leaves the repo', async () => {
    const repoId = await ensureRepo(tokenA)
    await rpc('repo/addMember', { repoId, userId: userB }, tokenA)
    const task = (await rpc('task/create', { repoId, title: 'Revoke' }, tokenA)).body as {
      id: number
    }
    const attached = (await (
      await upload(formFor('revoke.png', [1, 2], task.id), humanHeaders(tokenB))
    ).json()) as { id: string; attachmentRef: string }

    expect((await rpc('attachment/get', { id: attached.id }, tokenB)).response.status).toBe(200)
    const path = (await rpc('file/createAccessUrl', { ref: attached.attachmentRef }, tokenB)).body
      .accessPath as string
    expect((await fetch(base + path)).status).toBe(200)

    await rpc('repo/removeMember', { repoId, userId: userB }, tokenA)
    clearRepoVisibilityCache(userB)

    // 创建者 B 被移出库后不可读（createdByUserId 不是独立读路径）；
    // 同一票据在移除后重判归属 -> 403（撤权闭环，不依赖票据过期）
    expect((await rpc('attachment/get', { id: attached.id }, tokenB)).response.status).toBe(403)
    expect((await fetch(base + path)).status).toBe(403)
  })

  it('gates temporary credential deletion by the task repo and keeps non-temporary rejection', async () => {
    const repoId = await ensureRepo(tokenA)
    const task = (await rpc('task/create', { repoId, title: 'Temp' }, tokenA)).body as {
      id: number
    }
    const tempForm = formFor('secret.env', [1, 2, 3], task.id)
    tempForm.set('isTemporaryCredential', 'true')
    const temporary = (await (await upload(tempForm, humanHeaders(tokenA))).json()) as {
      id: string
      attachmentRef: string
    }

    // 非成员 403；成员可删；二次幂等
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: temporary.id }, tokenB)).response
        .status,
    ).toBe(403)
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: temporary.id }, tokenA)).body,
    ).toEqual({ deleted: true })
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: temporary.id }, tokenA)).body,
    ).toEqual({ deleted: true })

    // 已删内容的临时凭证：非成员读得到 409（409 先于归属 403，锁既有 B1 语义）
    const computerB = await insertComputer(userB, 0x71)
    const deletedRead = await getBin(rawRef(temporary.attachmentRef), {
      authorization: `Computer ${computerB.token}`,
    })
    expect(deletedRead.status).toBe(409)
    expect(((await deletedRead.json()) as Record<string, unknown>).code).toBe(
      'AttachmentContentDeleted',
    )

    // 非临时凭证：成员 400、非成员 403；不存在 404
    const durable = (await (
      await upload(formFor('durable.bin', [4], task.id), humanHeaders(tokenA))
    ).json()) as { id: string }
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: durable.id }, tokenA)).response.status,
    ).toBe(400)
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: durable.id }, tokenB)).response.status,
    ).toBe(403)
    expect(
      (await rpc('attachment/deleteTemporaryContent', { id: randomUUID() }, tokenA)).response
        .status,
    ).toBe(404)
  })

  it('fails closed for an attachment whose task row is missing', async () => {
    const id = randomUUID()
    const createdAt = Date.UTC(2026, 0, 1)
    await target.client.query(
      'INSERT INTO "attachments" ("id","taskId","createdByUserId","filename","extension","sizeBytes","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, 999999, userA, 'dangling.bin', 'bin', 3, createdAt],
    )
    mkdirSync(join(root, 'attachments', '20260101'), { recursive: true })
    writeFileSync(join(root, 'attachments', '20260101', `${id}.bin`), Buffer.from([1, 2, 3]))

    expect((await rpc('attachment/get', { id }, tokenA)).response.status).toBe(403)
    expect((await rpc('attachment/get', { id }, superToken)).response.status).toBe(200)
  })

  it('advertises unreadable refs in projections and rejects them at fetch (not silent success)', async () => {
    const repoB = await ensureRepo(tokenB, 'Projection B repo')
    const taskB = (await rpc('task/create', { repoId: repoB, title: 'B source' }, tokenB)).body as {
      id: number
    }
    const attached = (await (
      await upload(formFor('proj.png', [5, 5], taskB.id), humanHeaders(tokenB))
    ).json()) as { id: string; attachmentRef: string }

    const repoA = await ensureRepo(tokenA, 'Projection A repo')
    const created = await rpc(
      'task/create',
      { repoId: repoA, title: 'A ref', description: `[x](${attached.attachmentRef})` },
      tokenA,
    )
    expect(created.response.status).toBe(200)

    const fetched = await rpc('task/get', { id: created.body.id as number }, tokenA)
    const paths = (fetched.body.fileAccessPaths ?? {}) as Record<string, string>
    const accessPath = paths[attached.attachmentRef]
    expect(typeof accessPath).toBe('string')

    // 读路径被归属判定拒绝，不是静默成功
    const response = await fetch(base + accessPath)
    expect(response.status).toBe(403)
    expect(((await response.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    // 不经投影的 createAccessUrl 同样 403
    expect(
      (await rpc('file/createAccessUrl', { ref: attached.attachmentRef }, tokenA)).response.status,
    ).toBe(403)
  })

  it('rejects createAccessUrl for missing or metadata-mismatched attachments', async () => {
    const missing = await rpc(
      'file/createAccessUrl',
      { ref: 'mention://attachment/20260101/0198a123-4567-7890-abcd-ef0123456789.txt' },
      tokenA,
    )
    expect(missing.response.status).toBe(404)
    expect(missing.body.code).toBe('ObjectNotFound')

    const orphan = await uploadOrphan(tokenA)
    const mismatched = await rpc(
      'file/createAccessUrl',
      { ref: orphan.attachmentRef.replace(/\.png$/, '.bin') },
      tokenA,
    )
    expect(mismatched.response.status).toBe(404)
    expect(mismatched.body.code).toBe('ObjectNotFound')
  })

  it('gates task upload by the task repo membership', async () => {
    const repoId = await ensureRepo(tokenA, 'Upload gate repo')
    const task = (await rpc('task/create', { repoId, title: 'Gate' }, tokenA)).body as {
      id: number
    }

    const before = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "attachments"')
    const denied = await upload(formFor('denied.png', [1], task.id), humanHeaders(tokenB))
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')
    const after = await target.one<{ n: number }>('SELECT count(*)::int AS n FROM "attachments"')
    expect(after?.n).toBe(before?.n)
    const leftover = existsSync(join(root, 'attachments'))
      ? readdirSync(join(root, 'attachments'), { recursive: true, withFileTypes: true })
      : []
    expect(leftover.filter((entry) => entry.isFile())).toHaveLength(0)
    expect(leftover.some((entry) => entry.name.endsWith('.uploading'))).toBe(false)

    const ownerUpload = await upload(formFor('owner.png', [1], task.id), humanHeaders(tokenA))
    expect(ownerUpload.status).toBe(200)
    const ownerBody = (await ownerUpload.json()) as { id: string }
    const stored = await target.one<{ taskId: number; createdByUserId: number }>(
      'SELECT "taskId","createdByUserId" FROM "attachments" WHERE "id"=$1',
      [ownerBody.id],
    )
    expect(Number(stored?.taskId)).toBe(task.id)
    expect(Number(stored?.createdByUserId)).toBe(userA)

    const superUpload = await upload(formFor('super.png', [1], task.id), humanHeaders(superToken))
    expect(superUpload.status).toBe(200)

    // 非成员 owner 的 Computer：403；成员 owner 的 Computer：200
    const outsiderComputer = await insertComputer(userB, 0xa1)
    const outsiderSession = await insertSession(outsiderComputer.id)
    const outsiderUpload = await agentUpload(outsiderComputer, outsiderSession, task.id)
    expect(outsiderUpload.status).toBe(403)
    expect(((await outsiderUpload.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    const memberComputer = await insertComputer(userA, 0xa2)
    const memberSession = await insertSession(memberComputer.id, 2, 2)
    expect((await agentUpload(memberComputer, memberSession, task.id)).status).toBe(200)

    // 库成员（非 owner）可上传；非成员该任务不存在时仍 404
    await rpc('repo/addMember', { repoId, userId: userB }, tokenA)
    clearRepoVisibilityCache(userB)
    expect((await upload(formFor('member.png', [1], task.id), humanHeaders(tokenB))).status).toBe(
      200,
    )
    expect(
      (await upload(formFor('missing.png', [1], 2147483647), humanHeaders(tokenA))).status,
    ).toBe(404)

    // 孤儿上传不受归属判定影响（非成员无 taskId 仍 200）
    const orphan = await uploadOrphan(tokenB)
    expect(orphan.id).toBeTruthy()
  })

  it('applies the repo gate before the temporary-credential open check', async () => {
    const repoId = await ensureRepo(tokenA, 'Order repo')
    const task = (await rpc('task/create', { repoId, title: 'Order' }, tokenA)).body as {
      id: number
    }
    expect((await rpc('task/close', { id: task.id }, tokenA)).response.status).toBe(200)

    const deniedForm = formFor('secret.env', [1], task.id)
    deniedForm.set('isTemporaryCredential', 'true')
    const denied = await upload(deniedForm, humanHeaders(tokenB))
    expect(denied.status).toBe(403)
    expect(((await denied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    const memberForm = formFor('secret-member.env', [1], task.id)
    memberForm.set('isTemporaryCredential', 'true')
    expect((await upload(memberForm, humanHeaders(tokenA))).status).toBe(409)
  })

  it('fails closed for a task upload after the repo is soft-deleted', async () => {
    const repoId = await ensureRepo(tokenA, 'Soft delete upload repo')
    const task = (await rpc('task/create', { repoId, title: 'Soft' }, tokenA)).body as {
      id: number
    }
    expect((await rpc('repo/delete', { id: repoId }, tokenA)).response.status).toBe(200)

    const memberDenied = await upload(
      formFor('soft-member.png', [1], task.id),
      humanHeaders(tokenA),
    )
    expect(memberDenied.status).toBe(403)
    expect(((await memberDenied.json()) as Record<string, unknown>).code).toBe('PermissionDenied')

    // 超管 bypass：与读侧 assertAttachmentReadable 同口径
    const superAllowed = await upload(
      formFor('soft-super.png', [1], task.id),
      humanHeaders(superToken),
    )
    expect(superAllowed.status).toBe(200)
  })
})

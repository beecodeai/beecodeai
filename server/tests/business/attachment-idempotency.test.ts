import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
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

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let tokenA: string
let tokenB: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'attachment-idempotency-'))
  target = await openTestDatabase('attachment_idempotency')
  tokenA = await seedHumanSession(target.database, 'idem-a')
  tokenB = await seedHumanSession(target.database, 'idem-b')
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
  clearRepoVisibilityCache()
})

async function rpc(method: string, params: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function formFor(
  filename = 'shot.png',
  bytes: readonly number[] | Uint8Array = [1, 2, 3],
  taskId?: number,
) {
  const form = new FormData()
  form.set('file', new File([new Uint8Array(bytes)], filename, { type: 'image/png' }))
  if (taskId !== undefined) form.set('taskId', String(taskId))
  return form
}

function upload(form: FormData, token: string) {
  return fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers: humanHeaders(token),
    body: form,
  })
}

async function uploadWithTask(
  token: string,
  taskId: number,
  filename = 'shot.png',
  bytes: readonly number[] | Uint8Array = [1, 2, 3],
): Promise<{ id: string; attachmentRef: string }> {
  const response = await upload(formFor(filename, bytes, taskId), token)
  expect(response.status).toBe(200)
  return (await response.json()) as { id: string; attachmentRef: string }
}

async function uploadOrphan(
  token: string,
  filename = 'shot.png',
  bytes: readonly number[] | Uint8Array = [1, 2, 3],
): Promise<{ id: string; attachmentRef: string }> {
  const response = await upload(formFor(filename, bytes), token)
  expect(response.status).toBe(200)
  return (await response.json()) as { id: string; attachmentRef: string }
}

function attachmentFiles(): string[] {
  const files: string[] = []
  for (const date of readdirSync(join(root, 'attachments'), { withFileTypes: true })) {
    if (!date.isDirectory()) continue
    for (const file of readdirSync(join(root, 'attachments', date.name))) {
      if (!file.endsWith('.uploading')) files.push(join(date.name, file))
    }
  }
  return files
}

async function attachmentCount(where: string, params: unknown[]): Promise<number> {
  const row = await target.one<{ count: number | string }>(
    `SELECT count(*)::int AS count FROM "attachments" WHERE ${where}`,
    params,
  )
  return Number(row?.count ?? 0)
}

async function outboxCount(attachmentId: string): Promise<number> {
  const row = await target.one<{ count: number | string }>(
    'SELECT count(*)::int AS count FROM "searchOutbox" WHERE "kind"=$1 AND "sourceId"=$2',
    ['attachment', Number(attachmentId)],
  )
  return Number(row?.count ?? 0)
}

async function ensureRepo(token: string, name = 'Idempotency repo'): Promise<number> {
  const me = await rpc('auth/me', {}, token)
  const userId = Number((me.body as { user?: { id?: number } }).user?.id)
  const teams = await rpc('team/list', {}, token)
  const teamId = Number(
    (teams.body.items as Array<{ id: number; ownerUserId: number }>).find(
      (team) => Number(team.ownerUserId) === userId,
    )?.id ?? 1,
  )
  const created = await rpc(
    'repo/create',
    { teamId, name, repoType: 'git', gitUrl: 'git@example/a.git' },
    token,
  )
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

async function createTask(token: string, repoId: number, title: string): Promise<number> {
  const created = await rpc('task/create', { repoId, title }, token)
  expect(created.response.status).toBe(200)
  return created.body.id as number
}

describe('attachment idempotency', () => {
  it('reuses one attachment for the same task, filename and content', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskId = await createTask(tokenA, repoId, 'Duplicate upload')

    const first = await uploadWithTask(tokenA, taskId, 'shot.png', [1, 2, 3])
    const second = await uploadWithTask(tokenA, taskId, 'shot.png', [1, 2, 3])

    expect(second.id).toBe(first.id)
    expect(second.attachmentRef).toBe(first.attachmentRef)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskId, 'shot.png'])).toBe(1)
    expect(attachmentFiles()).toHaveLength(1)
    // 内容摘要落库（32 字节 sha256），后续重复上传按它判重。
    const digest = await target.one<{ length: number }>(
      'SELECT octet_length("contentHash") AS length FROM "attachments" WHERE "id"=$1',
      [Number(first.id)],
    )
    expect(digest?.length).toBe(32)
  })

  it('keeps uploads with different filenames separate', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskId = await createTask(tokenA, repoId, 'Different names')

    const first = await uploadWithTask(tokenA, taskId, 'a.png', [1, 2, 3])
    const second = await uploadWithTask(tokenA, taskId, 'b.png', [1, 2, 3])

    expect(second.id).not.toBe(first.id)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskId, 'a.png'])).toBe(1)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskId, 'b.png'])).toBe(1)
    expect(attachmentFiles()).toHaveLength(2)
  })

  it('keeps the same file in different tasks separate', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskA = await createTask(tokenA, repoId, 'Task A')
    const taskB = await createTask(tokenA, repoId, 'Task B')

    const first = await uploadWithTask(tokenA, taskA, 'shot.png', [7, 8, 9])
    const second = await uploadWithTask(tokenA, taskB, 'shot.png', [7, 8, 9])

    expect(second.id).not.toBe(first.id)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskA, 'shot.png'])).toBe(1)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskB, 'shot.png'])).toBe(1)
  })

  it('keeps orphan uploads separate because they have no task scope', async () => {
    const first = await uploadOrphan(tokenA, 'shot.png', [4, 5, 6])
    const second = await uploadOrphan(tokenA, 'shot.png', [4, 5, 6])

    expect(second.id).not.toBe(first.id)
    expect(await attachmentCount('"taskId" IS NULL AND "filename"=$1', ['shot.png'])).toBe(2)
  })

  it('reuses one row when two identical uploads race', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskId = await createTask(tokenA, repoId, 'Concurrent upload')

    const responses = await Promise.all([
      upload(formFor('shot.png', [9, 9, 9], taskId), tokenA),
      upload(formFor('shot.png', [9, 9, 9], taskId), tokenA),
    ])
    for (const response of responses) expect(response.status).toBe(200)
    const [first, second] = (await Promise.all(
      responses.map((response) => response.json()),
    )) as Array<{ id: string }>

    expect(second?.id).toBe(first?.id)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskId, 'shot.png'])).toBe(1)
    expect(attachmentFiles()).toHaveLength(1)
  })

  it('does not enqueue a second search refresh for a reused markdown attachment', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskId = await createTask(tokenA, repoId, 'Reused markdown')
    const bytes = new TextEncoder().encode('# 复用同一份文档\n')

    const first = await uploadWithTask(tokenA, taskId, 'notes.md', bytes)
    const second = await uploadWithTask(tokenA, taskId, 'notes.md', bytes)

    expect(second.id).toBe(first.id)
    expect(await outboxCount(first.id)).toBe(1)
  })

  it('reuses an attachment uploaded by a teammate in the same task', async () => {
    const repoId = await ensureRepo(tokenA)
    const taskId = await createTask(tokenA, repoId, 'Teammate upload')
    const repo = await rpc('repo/get', { id: repoId }, tokenA)
    const teamId = Number(repo.body.teamId)
    const me = await rpc('auth/me', {}, tokenB)
    const userB = Number((me.body as { user?: { id?: number } }).user?.id)
    expect((await rpc('team/addMember', { teamId, userId: userB }, tokenA)).response.status).toBe(
      200,
    )

    const first = await uploadWithTask(tokenA, taskId, 'shot.png', [2, 4, 6])
    const second = await uploadWithTask(tokenB, taskId, 'shot.png', [2, 4, 6])

    // 同一任务里另一名成员传同样的文件：复用同一行（附件按任务可见，不按上传者）。
    expect(second.id).toBe(first.id)
    expect(await attachmentCount('"taskId"=$1 AND "filename"=$2', [taskId, 'shot.png'])).toBe(1)
  })
})

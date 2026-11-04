import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { attachments, searchOutbox, taskEvents } from '../../src/db/schema.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'search-outbox-attachments')

beforeEach(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('search_outbox_routes')
  humanToken = await seedHumanSession(target.database, 'search-outbox-routes')
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir,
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
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepo(name: string) {
  const result = await rpc('repo/create', {
    teamId: 1,
    name,
    repoType: 'git',
    gitUrl: `https://example.test/${name}.git`,
  })
  expect(result.response.status).toBe(200)
  return Number(result.body.id)
}

function attachmentForm(filename: string, taskId?: number) {
  const form = new FormData()
  form.set('file', new File([new Uint8Array([1, 2, 3])], filename))
  if (taskId !== undefined) form.set('taskId', String(taskId))
  return form
}

async function uploadAttachment(filename: string, taskId?: number) {
  const response = await fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers: humanHeaders(humanToken),
    body: attachmentForm(filename, taskId),
  })
  expect(response.status).toBe(200)
  return (await response.json()) as { id: string; attachmentRef: string }
}

async function createTask(repoId: number, description?: string) {
  const result = await rpc('task/create', {
    repoId,
    title: '附件搜索任务',
    ...(description ? { description } : {}),
  })
  expect(result.response.status).toBe(200)
  return Number(result.body.id)
}

async function attachmentOutboxRows() {
  return (await target.database.orm.select().from(searchOutbox)).filter(
    (row) => row.kind === 'attachment',
  )
}

describe('search outbox route integration', () => {
  it('enqueues Task create and only actual indexed Task field changes', async () => {
    const repoId = await createRepo('search-one')
    const created = await rpc('task/create', {
      repoId,
      title: 'Original',
      description: 'Body',
    })
    expect(created.response.status).toBe(200)
    const taskId = Number(created.body.id)

    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { kind: 'task', sourceId: taskId },
    ])

    await rpc('task/update', { id: taskId, title: 'Original', isRecurring: true })
    expect(await target.database.orm.select().from(searchOutbox)).toHaveLength(1)

    await rpc('task/update', { id: taskId, description: 'Changed body' })
    expect(await target.database.orm.select().from(searchOutbox)).toMatchObject([
      { kind: 'task', sourceId: taskId },
      { kind: 'task', sourceId: taskId },
    ])
  })

  it('re-enqueues only the indexed event window plus attachments when the title changes', async () => {
    const repoId = await createRepo('search-rename')
    const taskId = await createTask(repoId, 'Body')
    // 只有 Markdown 会被索引：非 Markdown 不该在改名时入队。
    await target.database.orm.insert(attachments).values([
      {
        taskId,
        createdByUserId: null,
        filename: 'note.md',
        extension: 'md',
        sizeBytes: 3,
        createdAt: 1,
      },
      {
        taskId,
        createdByUserId: null,
        filename: 'image.png',
        extension: 'png',
        sizeBytes: 3,
        createdAt: 2,
      },
    ])
    // 超过索引上限：只有前 1000 条事件在索引窗口内，改名不能把它们补进来。
    await target.database.orm.insert(taskEvents).values(
      Array.from({ length: 1001 }, (_, index) => ({
        taskId,
        type: 'comment',
        authorType: 'user',
        createdAt: index + 1,
        content: `event-${index + 1}`,
      })),
    )
    await target.database.orm.delete(searchOutbox)

    const renamed = await rpc('task/update', { id: taskId, title: '重命名后' })
    expect(renamed.response.status).toBe(200)

    const rows = await target.database.orm.select().from(searchOutbox)
    expect(rows.filter((row) => row.kind === 'task')).toHaveLength(1)
    // 只入队 note.md；image.png 不是 Markdown，不该产生 outbox 行
    expect(rows.filter((row) => row.kind === 'attachment')).toHaveLength(1)
    expect(rows.filter((row) => row.kind === 'event')).toHaveLength(1000)
  })

  it('refreshes the Task and its eligible non-empty Events after a Repo change', async () => {
    const originalRepoId = await createRepo('search-source')
    const targetRepoId = await createRepo('search-target')
    const created = await rpc('task/create', { repoId: originalRepoId, title: 'Move me' })
    const taskId = Number(created.body.id)
    await rpc('comment/create', { taskId, content: 'event text' })
    await rpc('comment/create', { taskId, content: '   ' })
    const before = await target.database.orm.select().from(searchOutbox)
    const indexedEvent = before.find((row) => row.kind === 'event')
    expect(indexedEvent).toBeDefined()

    const changed = await rpc('task/update', { id: taskId, repoId: targetRepoId })
    expect(changed.response.status).toBe(200)

    const rows = await target.database.orm.select().from(searchOutbox)
    expect(rows.filter((row) => row.kind === 'task' && row.sourceId === taskId)).toHaveLength(2)
    expect(
      rows.filter((row) => row.kind === 'event' && row.sourceId === indexedEvent?.sourceId),
    ).toHaveLength(2)
  })
  it('enqueues only Markdown attachments uploaded with a Task', async () => {
    const repoId = await createRepo('attachment-search')
    const taskId = await createTask(repoId)
    const markdown = await uploadAttachment('note.md', taskId)
    await uploadAttachment('shot.png', taskId)
    await uploadAttachment('orphan.md')

    expect(await attachmentOutboxRows()).toMatchObject([
      { kind: 'attachment', sourceId: Number(markdown.id) },
    ])
  })

  it('enqueues newly claimed orphan Markdown at Task creation, but not non-Markdown or cross-Task references', async () => {
    const repoId = await createRepo('claim-search')
    const markdown = await uploadAttachment('note.md')
    const image = await uploadAttachment('shot.png')
    expect(await attachmentOutboxRows()).toEqual([])

    await createTask(
      repoId,
      `附件 [note](${markdown.attachmentRef}) 与 [shot](${image.attachmentRef})`,
    )
    expect(await attachmentOutboxRows()).toMatchObject([
      { kind: 'attachment', sourceId: Number(markdown.id) },
    ])

    await createTask(repoId, `再次引用 [note](${markdown.attachmentRef})`)
    expect(await attachmentOutboxRows()).toHaveLength(1)
  })

  it('re-enqueues Markdown attachments after a Repo change', async () => {
    const sourceRepoId = await createRepo('repo-source')
    const targetRepoId = await createRepo('repo-target')
    const markdown = await uploadAttachment('note.md')
    const taskId = await createTask(sourceRepoId, `附件 [note](${markdown.attachmentRef})`)
    await target.database.orm.delete(searchOutbox)

    const changed = await rpc('task/update', { id: taskId, repoId: targetRepoId })
    expect(changed.response.status).toBe(200)
    expect(await attachmentOutboxRows()).toMatchObject([
      { kind: 'attachment', sourceId: Number(markdown.id) },
    ])
  })
})

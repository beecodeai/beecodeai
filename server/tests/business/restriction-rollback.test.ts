import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { ATTACHMENT_MAX_BYTES } from '../../src/attachment-limits.js'
import { commitAttachment } from '../../src/attachment-routes.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let server: Server
let base: string
let deps: ServerDependencies
let target: OpenTestDatabase
let humanToken: string
let humanUserId: number

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'restriction-rollback-'))
  target = await openTestDatabase('restriction_rollback')
  db = target.database
  humanToken = await seedHumanSession(db, 'restriction-rollback')
  const humanRow = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" ORDER BY "id" DESC LIMIT 1',
  )
  if (!humanRow) throw new Error('missing human user')
  humanUserId = Number(humanRow.id)
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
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

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepoAndTask(repoName = 'Repo', title = 'Task') {
  const repo = await rpc('repo/create', {
    name: repoName,
    gitUrl: `https://example.test/${encodeURIComponent(repoName)}.git`,
  })
  expect(repo.response.status).toBe(200)
  const task = await rpc('task/create', { repoId: repo.body.id, title })
  expect(task.response.status).toBe(200)
  // owner 动作只认负责人：测试任务统一把创建者设为负责人（真实产品里由分配 Agent / 转交产生）。
  const owner = await rpc('task/setOwner', {
    id: task.body.id,
    userId: task.body.createdByUserId,
  })
  expect(owner.response.status).toBe(200)
  return task.body
}

describe('session/get RPC contract', () => {
  it('accepts sessionId and rejects the legacy id field', async () => {
    const computerId = (await rpc('computer/create', { name: 'Contract computer' })).body
      .computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent contract-agent',
      computerId,
      runtimeType: 'claude',
    })
    const task = await createRepoAndTask('contract-repo', 'Contract task')
    await target.client.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,$1,1,$2,'active',1,1)`,
      [task.id, computerId],
    )

    const found = await rpc('session/get', { sessionId: 1 })
    expect(found.response.status).toBe(200)
    expect(found.body).toMatchObject({ id: 1, desiredState: 'active' })

    const legacy = await rpc('session/get', { id: 1 })
    expect(legacy.response.status).toBe(400)
    expect(legacy.body.code).toBe('InvalidParams')
  })
})

describe('bounded Task and Session pagination', () => {
  it('pages Tasks by updatedAt/id, binds cursors to filters, and preserves legacy full lists', async () => {
    const first = await createRepoAndTask('page-repo', 'Task 1')
    const repoId = first.repoId as number
    await target.client.query(
      `INSERT INTO "tasks" ("repoId","title","description","status","createdAt","updatedAt")
       SELECT $1, 'Task ' || value, '', CASE WHEN value <= 55 THEN 'closed' ELSE 'open' END,
              value, value
       FROM generate_series(2, 60) AS value`,
      [repoId],
    )

    const firstPage = await rpc('task/list', { status: 'closed', limit: 50 })
    expect(firstPage.response.status).toBe(200)
    expect(firstPage.body.items).toHaveLength(50)
    expect(firstPage.body).toMatchObject({ hasMore: true, total: 54 })
    const firstIds = (firstPage.body.items as Array<{ id: number }>).map((task) => task.id)

    const secondPage = await rpc('task/list', {
      status: 'closed',
      limit: 50,
      cursor: firstPage.body.nextCursor,
    })
    expect(secondPage.body).toMatchObject({ hasMore: false, total: 54 })
    expect(secondPage.body.items).toHaveLength(4)
    expect(
      (secondPage.body.items as Array<{ id: number }>).every((task) => !firstIds.includes(task.id)),
    ).toBe(true)

    const mismatched = await rpc('task/list', {
      status: 'open',
      limit: 50,
      cursor: firstPage.body.nextCursor,
    })
    expect(mismatched.response.status).toBe(400)
    expect(mismatched.body.code).toBe('InvalidParams')

    const legacy = await rpc('task/list', { status: 'closed' })
    expect(legacy.body.items).toHaveLength(54)
  })

  it('omits description from task/list rows but keeps it in task/get', async () => {
    const repo = (
      await rpc('repo/create', {
        name: 'List projection repo',
        gitUrl: 'https://example.test/list-projection.git',
      })
    ).body
    const created = (
      await rpc('task/create', {
        repoId: repo.id,
        title: 'With description',
        description: 'detail-only body',
      })
    ).body

    for (const params of [{}, { limit: 50 }]) {
      const listed = await rpc('task/list', params)
      const row = (listed.body.items as Array<Record<string, unknown>>).find(
        (item) => item.id === created.id,
      )
      expect(row).toBeDefined()
      expect(row).not.toHaveProperty('description')
      expect(row).toHaveProperty('title', 'With description')
    }

    const paged = await rpc('task/list', { limit: 50 })
    expect(paged.body).toMatchObject({ hasMore: expect.any(Boolean), total: expect.any(Number) })
    expect(paged.body).toHaveProperty('nextCursor')

    const detail = await rpc('task/get', { id: created.id })
    expect(detail.body).toHaveProperty('description', 'detail-only body')
  })

  it('returns one latest Session per Task/Agent and pages Task history newest first', async () => {
    const task = await createRepoAndTask('session-page-repo', 'Session page task')
    await target.client.query(
      `INSERT INTO "sessions" ("taskId","agentId","computerId","desiredState","lastStatus","createdAt","updatedAt") VALUES
       ($1,1,1,'ended','ended',10,10),
       ($1,1,1,'active','turn_running',20,20),
       ($1,2,1,'ended','failed',15,15)`,
      [task.id],
    )

    const latest = await rpc('session/list', {
      taskIds: [task.id],
      latestPerTaskAgent: true,
      limit: 50,
    })
    expect(latest.body).toMatchObject({ hasMore: false, total: 2 })
    expect(latest.body.items).toMatchObject([
      { agentId: 1, createdAt: 20 },
      { agentId: 2, createdAt: 15 },
    ])

    const history = await rpc('session/list', { taskId: task.id, limit: 2 })
    expect(history.body).toMatchObject({ hasMore: true, total: 3 })
    expect(
      (history.body.items as Array<{ createdAt: number }>).map((item) => item.createdAt),
    ).toEqual([20, 15])
  })
})

describe('legacy permissive inbound schemas', () => {
  it('strips unknown top-level fields from every inbound request', async () => {
    const created = await rpc('repo/create', {
      name: 'Fixture repo repo.with.dot',

      gitUrl: 'https://example.test/repo.git',
      extensionField: { future: true },
    })
    expect(created.response.status).toBe(200)
    expect(created.body).not.toHaveProperty('extensionField')

    const listed = await rpc('repo/list', { extensionField: true })
    expect(listed.response.status).toBe(200)
    expect(listed.body).not.toHaveProperty('extensionField')
  })

  it('ignores unknown fields on list, memory, PR, and transient requests', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent agent',
      computerId: computer,
      runtimeType: 'claude',
    })
    const task = await createRepoAndTask()
    const listCalls: Array<[string, Record<string, unknown>]> = [
      ['agent/list', { extensionField: true }],
      ['collection/list', { extensionField: true }],
      ['credential/list', { extensionField: true }],
      ['modelProvider/list', { extensionField: true }],
      ['repo/list', { extensionField: true }],
      ['task/list', { extensionField: true }],
      ['memory/list', { repoId: task.repoId, extensionField: true }],
    ]
    for (const [method, params] of listCalls) {
      const result = await rpc(method, params)
      expect(result.response.status, method).toBe(200)
    }
    // 这两条会触达 Daemon，测试环境无 endpoint；只断言未知字段不再被 schema 拒绝。
    const daemonCalls: Array<[string, Record<string, unknown>]> = [
      [
        'pullRequest/view',
        { taskId: task.id, url: 'https://github.com/example/repo/pull/1', extensionField: true },
      ],
      ['agent/modelOptions', { computerId: computer, runtimeType: 'claude', extensionField: true }],
    ]
    for (const [method, params] of daemonCalls) {
      const result = await rpc(method, params)
      expect(result.body.code, method).not.toBe('InvalidParams')
    }
  })

  it('strips unknown fields across CRUD, comment, workflow, and transient routes', async () => {
    const computer = (await rpc('computer/create', { name: 'C', extensionField: true })).body
      .computerId as number
    const agent = await rpc('agent/create', {
      name: 'Fixture agent agent',

      computerId: computer,
      runtimeType: 'claude',
      extensionField: true,
    })
    expect(agent.response.status).toBe(200)
    expect(agent.body).not.toHaveProperty('extensionField')
    const task = await createRepoAndTask()
    expect((await rpc('task/get', { id: task.id, extensionField: true })).response.status).toBe(200)
    expect(
      (await rpc('task/update', { id: task.id, description: 'updated', extensionField: true }))
        .response.status,
    ).toBe(200)
    expect(
      (await rpc('task/getEvents', { taskId: task.id, extensionField: true })).response.status,
    ).toBe(200)
    expect((await rpc('session/get', { sessionId: 999999, extensionField: true })).body.code).toBe(
      'SessionNotFound',
    )
  })

  it('strips unknown fields inside task update-agent changes', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    await rpc('agent/create', {
      name: 'Fixture agent agent',
      computerId: computer,
      runtimeType: 'claude',
    })
    const task = await createRepoAndTask()
    const updated = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 1, futureField: 'ignored' }],
    })
    expect(updated.response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(JSON.stringify(events.at(-1))).not.toContain('futureField')
  })
})

describe('legacy workflow and event query behavior', () => {
  it('allows empty human content for every workflow action while preserving transition checks', async () => {
    const allowed = [
      'proposal',
      'acceptance',
      'accept',
      'confirm',
      'reject',
      'rediscuss',
      'end',
      'enter-privileged',
      'exit-privileged',
    ]
    const { isHumanWorkflowContentOptional } = await import('../../src/comment-routes.js')
    // accept 例外：内容必须为空，不算「可选正文」。
    expect(allowed.filter(isHumanWorkflowContentOptional)).toEqual(
      allowed.filter((action) => action !== 'accept'),
    )

    const task = await createRepoAndTask()
    const ended = await rpc('comment/create', {
      taskId: task.id,
      content: '',
      workflowAction: 'end',
    })
    expect(ended.response.status).toBe(200)
    expect((await rpc('task/get', { id: task.id })).body.workflowStage).toBe('done')

    const plain = await createRepoAndTask('plain')
    expect((await rpc('comment/create', { taskId: plain.id, content: '' })).response.status).toBe(
      400,
    )
    // done 是终态：end 不再允许，按阶段拒绝（不看卡、不看内容）。
    await target.client.query(`UPDATE "tasks" SET "workflowStage"='done' WHERE "id"=${plain.id}`)
    expect(
      (
        await rpc('comment/create', {
          taskId: plain.id,
          content: '',
          workflowAction: 'end',
        })
      ).response.status,
    ).toBe(409)
    expect(
      (
        await rpc('comment/create', {
          taskId: plain.id,
          content: 'ending again',
          workflowAction: 'end',
        })
      ).response.status,
    ).toBe(409)
  })

  it('returns every remaining event and an empty list for a missing task', async () => {
    const task = await createRepoAndTask()
    for (let index = 0; index < 125; index += 1)
      await target.client.query(
        `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","authorTaskId","createdAt","content") VALUES ($1,'comment',NULL,'user',NULL,$2,$3)`,
        [task.id, index + 10, `event-${index}`],
      )

    const all = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as unknown[]
    expect(all).toHaveLength(126)
    const tail = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 100 })).body
      .items as Array<{ id: number }>
    expect(tail.every((event) => event.id > 100)).toBe(true)
    expect((await rpc('task/getEvents', { taskId: 999999 })).body).toEqual({ items: [] })

    const firstPage = await rpc('task/getEvents', {
      taskId: task.id,
      afterEventId: 0,
      throughEventId: task.lastEventId,
      limit: 50,
    })
    expect(firstPage.body).toMatchObject({ hasMore: false })
    expect(firstPage.body.items).toHaveLength(1)

    const watermarked = await rpc('task/getEvents', {
      taskId: task.id,
      afterEventId: 0,
      throughEventId: 1000,
    })
    expect(watermarked.body).toMatchObject({ hasMore: true })
    expect(watermarked.body.items).toHaveLength(50)
  })
})

describe('attachment upload limit', () => {
  it('uses the fixed 25 MiB limit and rejects one byte over it', async () => {
    const maxBytes = 25 * 1024 * 1024
    const task = await createRepoAndTask()

    const upload = async (size: number) => {
      const form = new FormData()
      form.set('taskId', String(task.id))
      form.set('file', new File([new Uint8Array(size)], 'large.bin'))
      return fetch(`${base}/api/attachment/upload`, {
        method: 'POST',
        headers: humanHeaders(humanToken),
        body: form,
      })
    }
    const accepted = await upload(maxBytes)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toMatchObject({
      filename: 'large.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: maxBytes,
    })
    expect((await upload(maxBytes + 1)).status).toBe(413)
    for (const [field, value] of [
      ['filename', ''],
      ['mediaType', ''],
    ] as const) {
      const invalid = new FormData()
      invalid.set('taskId', String(task.id))
      invalid.set('file', new File([new Uint8Array([1])], 'valid.bin'))
      invalid.set(field, value)
      expect(
        (
          await fetch(`${base}/api/attachment/upload`, {
            method: 'POST',
            headers: humanHeaders(humanToken),
            body: invalid,
          })
        ).status,
        field,
      ).toBe(400)
    }
    expect(await target.one('SELECT count(*)::int AS count FROM "attachments"')).toEqual({
      count: 1,
    })
    const files = existsSync(deps.attachmentDir)
      ? readdirSync(deps.attachmentDir, { recursive: true, withFileTypes: true })
      : []
    expect(files.filter((entry) => entry.isFile())).toHaveLength(1)
    expect(files.some((entry) => entry.name.endsWith('.uploading'))).toBe(false)

    const json = await fetch(`${base}/api/task/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
      body: JSON.stringify({ id: task.id, padding: 'x'.repeat(10 * 1024 * 1024) }),
    })
    expect(json.status).toBe(413)
  })

  it('rejects non-multipart attachment uploads without buffering their body', async () => {
    const response = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', ...humanHeaders(humanToken) },
      body: new Uint8Array(10 * 1024 * 1024 + 1),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'InvalidParams',
      message: 'Attachment upload requires multipart/form-data',
    })
  })

  it('rejects commit metadata that disagrees with the staged file', async () => {
    const tempPath = join(root, 'mismatch.uploading')
    writeFileSync(tempPath, new Uint8Array([1, 2]))

    await expect(
      commitAttachment(deps, {
        filename: 'mismatch.bin',
        tempPath,
        sizeBytes: 1,
        actor: { userId: 1, isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'InternalError', message: '附件大小不一致' })
  })

  it('rejects an oversized staged file even when the declared size is within the limit', async () => {
    const tempPath = join(root, 'oversized.uploading')
    writeFileSync(tempPath, new Uint8Array(ATTACHMENT_MAX_BYTES + 1))

    await expect(
      commitAttachment(deps, {
        filename: 'oversized.bin',
        tempPath,
        sizeBytes: ATTACHMENT_MAX_BYTES,
        actor: { userId: 1, isSuperAdmin: false },
      }),
    ).rejects.toMatchObject({ code: 'PayloadTooLarge', message: '长期附件最大 25 MiB' })
  })
})

describe('legacy ordering', () => {
  it('orders tasks and repos by createdAt descending', async () => {
    for (const [id, name, createdAt, taskId] of [
      [10, 'Older', 100, 1],
      [11, 'Newer', 200, 2],
    ] as const) {
      await target.client.query(
        `INSERT INTO "repos" ("id","name","repoType","gitUrl","ownerUserId","createdAt","updatedAt") VALUES ($1,$2,'git',$3,$5,$4,$4)`,
        [id, name, `https://example.test/${id}.git`, createdAt, humanUserId],
      )
      await target.client.query(
        `INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","pausedAgentIds","relatedIds","recurringAgentIds","credentialIds","referencedRepoIds","createdAt","updatedAt") VALUES ($1,$2,$3,'','open','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,$4,$4)`,
        [taskId, id, name, createdAt],
      )
    }
    expect(((await rpc('repo/list')).body.items as Array<{ id: number }>).map((x) => x.id)).toEqual(
      [11, 10],
    )
    expect(((await rpc('task/list')).body.items as Array<{ id: number }>).map((x) => x.id)).toEqual(
      [2, 1],
    )
  })

  it('orders collections by order then createdAt descending', async () => {
    await target.client.query(`
      INSERT INTO "collections" ("id","ownerUserId","name","repoIds","order","createdAt","updatedAt") VALUES
        (1,(SELECT "id" FROM "users" LIMIT 1),'low','[]'::jsonb,1,300,300),
        (2,(SELECT "id" FROM "users" LIMIT 1),'high-old','[]'::jsonb,2,100,100),
        (3,(SELECT "id" FROM "users" LIMIT 1),'high-new','[]'::jsonb,2,200,200)
    `)
    expect(
      ((await rpc('collection/list')).body.items as Array<{ name: string }>).map((x) => x.name),
    ).toEqual(['high-new', 'high-old', 'low'])
  })
})

describe('legacy repo mutation and slug behavior', () => {
  it('allocates numeric IDs and normalizes required case-insensitive unique names', async () => {
    const first = await rpc('repo/create', {
      name: '  Example Repo  ',
      gitUrl: 'https://example.test/a.git',
    })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({
      id: expect.any(Number),
      name: 'Example Repo',
      repoType: 'git',
    })
    expect(
      (await rpc('repo/create', { name: 'example repo', gitUrl: 'https://example.test/b.git' }))
        .response.status,
    ).toBe(409)
    expect(
      (await rpc('repo/create', { name: '   ', gitUrl: 'https://example.test/c.git' })).response
        .status,
    ).toBe(400)
  })

  it('keeps repoType immutable while safely ignoring legacy Git host Computer input', async () => {
    const computer = (await rpc('computer/create', { name: 'C' })).body.computerId as number
    const created = await rpc('repo/create', {
      name: 'Repo 2',
      repoType: 'git',
      computerId: computer,
      gitUrl: 'https://example.test/x.git',
    })
    expect(created.body.computerId).toBeNull()
    const repoId = created.body.id as number

    const local = await rpc('repo/update', {
      id: repoId,
      repoType: 'local_path',
      localPath: '/workspace/repo',
      gitUrl: null,
    })
    expect(local.response.status).toBe(409)
    expect(local.body.code).toBe('ImmutableField')

    const otherComputer = (await rpc('computer/create', { name: 'Other' })).body
      .computerId as number
    const changedComputer = await rpc('repo/update', { id: repoId, computerId: otherComputer })
    expect(changedComputer.response.status).toBe(200)
    expect(changedComputer.body).toMatchObject({ computerId: null })
  })
})

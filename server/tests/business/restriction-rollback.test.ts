import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string
let db: ServerDatabase
let server: Server
let base: string
let deps: ServerDependencies
let previousUploadMax: string | undefined

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'restriction-rollback-'))
  db = openDatabase(join(root, 'server.db'))
  previousUploadMax = process.env.BEECODEAI_UPLOAD_MAX_BYTES
  deps = createServerDependencies(db, {
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter(), version: 'test' })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  db.close()
  if (previousUploadMax === undefined) delete process.env.BEECODEAI_UPLOAD_MAX_BYTES
  else process.env.BEECODEAI_UPLOAD_MAX_BYTES = previousUploadMax
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function createRepoAndTask(repoId = 'repo', title = 'Task') {
  expect(
    (await rpc('repo/create', { id: repoId, gitUrl: `https://example.test/${repoId}.git` }))
      .response.status,
  ).toBe(200)
  const task = await rpc('task/create', { repoId, title })
  expect(task.response.status).toBe(200)
  return task.body
}

describe('session/get RPC contract', () => {
  it('accepts sessionId and rejects the legacy id field', async () => {
    const computerId = (await rpc('computer/create', { displayName: 'Contract computer' })).body
      .computerId as string
    await rpc('agent/create', { id: 'contract-agent', computerId, runtimeType: 'claude' })
    const task = await createRepoAndTask('contract-repo', 'Contract task')
    db.sqlite
      .prepare(
        "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES('session-contract',?,?,?,'active',1,1)",
      )
      .run(task.id, 'contract-agent', computerId)

    const found = await rpc('session/get', { sessionId: 'session-contract' })
    expect(found.response.status).toBe(200)
    expect(found.body).toMatchObject({ id: 'session-contract', desiredState: 'active' })

    const legacy = await rpc('session/get', { id: 'session-contract' })
    expect(legacy.response.status).toBe(400)
    expect(legacy.body.code).toBe('InvalidParams')
  })
})

describe('legacy permissive inbound schemas', () => {
  it('strips unknown top-level fields while preserving legacy strict list schemas', async () => {
    const created = await rpc('repo/create', {
      id: 'repo.with.dot',
      gitUrl: 'https://example.test/repo.git',
      extensionField: { future: true },
    })
    expect(created.response.status).toBe(200)
    expect(created.body).not.toHaveProperty('extensionField')

    const strictList = await rpc('repo/list', { extensionField: true })
    expect(strictList.response.status).toBe(400)
    expect(strictList.body.code).toBe('InvalidParams')
  })

  it('preserves every legacy strict list, memory, PR, and transient contract', async () => {
    const computer = (await rpc('computer/create', { displayName: 'C' })).body.computerId as string
    await rpc('agent/create', { id: 'agent', computerId: computer, runtimeType: 'claude' })
    const task = await createRepoAndTask()
    const strictCalls: Array<[string, Record<string, unknown>]> = [
      ['agent/list', { extensionField: true }],
      ['collection/list', { extensionField: true }],
      ['credential/list', { extensionField: true }],
      ['modelProvider/list', { extensionField: true }],
      ['repo/list', { extensionField: true }],
      ['task/list', { extensionField: true }],
      ['memory/list', { agentId: 'agent', extensionField: true }],
      [
        'pullRequest/view',
        { taskId: task.id, url: 'https://github.com/example/repo/pull/1', extensionField: true },
      ],
      ['runtime/listModels', { computerId: computer, runtimeType: 'claude', extensionField: true }],
    ]
    for (const [method, params] of strictCalls) {
      const result = await rpc(method, params)
      expect(result.response.status, method).toBe(400)
      expect(result.body.code, method).toBe('InvalidParams')
    }
  })

  it('strips unknown fields across CRUD, comment, workflow, and transient routes', async () => {
    const computer = (await rpc('computer/create', { displayName: 'C', extensionField: true })).body
      .computerId as string
    const agent = await rpc('agent/create', {
      id: 'agent',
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
      (await rpc('comment/list', { taskId: task.id, extensionField: true })).response.status,
    ).toBe(200)
    expect(
      (await rpc('session/get', { sessionId: 'missing', extensionField: true })).body.code,
    ).toBe('SessionNotFound')
  })

  it('strips unknown fields inside task update-agent changes', async () => {
    const computer = (await rpc('computer/create', { displayName: 'C' })).body.computerId as string
    await rpc('agent/create', { id: 'agent', computerId: computer, runtimeType: 'claude' })
    const task = await createRepoAndTask()
    const updated = await rpc('task/updateAgents', {
      id: task.id,
      changes: [{ action: 'assign_agent', agentId: 'agent', futureField: 'ignored' }],
    })
    expect(updated.response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: task.id })).body.items as Array<
      Record<string, unknown>
    >
    expect(JSON.stringify(events.at(-1))).not.toContain('futureField')
  })
})

describe('legacy workflow and event query behavior', () => {
  it('allows empty human content only for the five legacy optional workflow actions', async () => {
    const allowed = ['approve-proposal', 'accept', 'end', 'enter-privileged', 'exit-privileged']
    const { isHumanWorkflowContentOptional } = await import('../../src/comment-routes.js')
    expect(allowed.filter(isHumanWorkflowContentOptional)).toEqual(allowed)
    expect(isHumanWorkflowContentOptional('request-review')).toBe(false)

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
    expect(
      (
        await rpc('comment/create', {
          taskId: plain.id,
          content: '',
          workflowAction: 'request-review',
        })
      ).response.status,
    ).toBe(400)
    expect(
      (
        await rpc('comment/create', {
          taskId: plain.id,
          content: 'requesting review',
          workflowAction: 'request-review',
        })
      ).response.status,
    ).toBe(409)
  })

  it('returns every remaining event and an empty list for a missing task', async () => {
    const task = await createRepoAndTask()
    const insert = db.sqlite.prepare(
      "INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,payload) VALUES(?,'comment',NULL,'human',NULL,?,?)",
    )
    for (let index = 0; index < 125; index += 1)
      insert.run(task.id, index + 10, JSON.stringify({ content: `event-${index}` }))

    const all = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 0 })).body
      .items as unknown[]
    expect(all).toHaveLength(126)
    const tail = (await rpc('task/getEvents', { taskId: task.id, afterEventId: 100 })).body
      .items as Array<{ id: number }>
    expect(tail.every((event) => event.id > 100)).toBe(true)
    expect((await rpc('task/getEvents', { taskId: 'missing' })).body).toEqual({ items: [] })
  })
})

describe('legacy attachment upload limit', () => {
  it('streams multipart independently while JSON remains capped at 10 MiB', async () => {
    const maxBytes = 10 * 1024 * 1024 + 1024
    process.env.BEECODEAI_UPLOAD_MAX_BYTES = String(maxBytes)
    const task = await createRepoAndTask()

    const upload = async (size: number) => {
      const form = new FormData()
      form.set('taskId', String(task.id))
      form.set('file', new File([new Uint8Array(size)], 'large.bin'))
      return fetch(`${base}/api/attachment/upload`, { method: 'POST', body: form })
    }
    const defaulted = await upload(maxBytes)
    expect(defaulted.status).toBe(200)
    expect(await defaulted.json()).toMatchObject({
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
        (await fetch(`${base}/api/attachment/upload`, { method: 'POST', body: invalid })).status,
        field,
      ).toBe(400)
    }
    expect(db.sqlite.prepare('SELECT count(*) AS count FROM attachments').get()).toEqual({
      count: 1,
    })
    const files = existsSync(deps.attachmentDir)
      ? readdirSync(deps.attachmentDir, { recursive: true, withFileTypes: true })
      : []
    expect(files.filter((entry) => entry.isFile())).toHaveLength(1)
    expect(files.some((entry) => entry.name.endsWith('.uploading'))).toBe(false)

    const json = await fetch(`${base}/api/task/get`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: task.id, padding: 'x'.repeat(10 * 1024 * 1024) }),
    })
    expect(json.status).toBe(413)
  })
})

describe('legacy ordering', () => {
  it('orders tasks and repos by createdAt descending', async () => {
    for (const [id, createdAt] of [
      ['older', 100],
      ['newer', 200],
    ] as const) {
      db.sqlite
        .prepare(
          "INSERT INTO repos(id,repoType,gitUrl,credentialIds,createdAt,updatedAt) VALUES(?,'git',?,'[]',?,?)",
        )
        .run(id, `https://example.test/${id}.git`, createdAt, createdAt)
      db.sqlite
        .prepare(
          "INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,pausedAgentIds,relatedIds,recurringAgentIds,credentialIds,referencedRepoIds,createdAt,updatedAt) VALUES(?,?,?,?,?,'open','[]','[]','[]','[]','[]','[]',?,?)",
        )
        .run(`task-${id}`, createdAt, id, id, '', createdAt, createdAt)
    }
    expect(((await rpc('repo/list')).body.items as Array<{ id: string }>).map((x) => x.id)).toEqual(
      ['newer', 'older'],
    )
    expect(((await rpc('task/list')).body.items as Array<{ id: string }>).map((x) => x.id)).toEqual(
      ['task-newer', 'task-older'],
    )
  })

  it('orders collections by order then createdAt descending', async () => {
    db.sqlite.exec(`
      INSERT INTO collections(id,name,repoIds,"order",createdAt,updatedAt) VALUES
        (1,'low','[]',1,300,300),
        (2,'high-old','[]',2,100,100),
        (3,'high-new','[]',2,200,200)
    `)
    expect(
      ((await rpc('collection/list')).body.items as Array<{ name: string }>).map((x) => x.name),
    ).toEqual(['high-new', 'high-old', 'low'])
  })
})

describe('legacy repo mutation and slug behavior', () => {
  it('defaults repoType to git and accepts legacy 1-64 character slugs including dots', async () => {
    for (const id of ['a', 'repo.with-dots_1', `a${'b'.repeat(62)}z`]) {
      const result = await rpc('repo/create', { id, gitUrl: `https://example.test/${id}.git` })
      expect(result.response.status, id).toBe(200)
      expect(result.body.repoType).toBe('git')
    }
    for (const id of ['.bad', 'bad.', `a${'b'.repeat(64)}`])
      expect(
        (await rpc('repo/create', { id, gitUrl: 'https://example.test/x.git' })).response.status,
      ).toBe(400)
  })

  it('updates repoType and localPath atomically while keeping computerId immutable', async () => {
    const computer = (await rpc('computer/create', { displayName: 'C' })).body.computerId as string
    db.sqlite
      .prepare(
        "INSERT INTO repos(id,repoType,computerId,gitUrl,localPath,credentialIds,createdAt,updatedAt) VALUES('switchable','git',?,'https://example.test/x.git',NULL,'[]',1,1)",
      )
      .run(computer)

    const local = await rpc('repo/update', {
      id: 'switchable',
      repoType: 'local_path',
      localPath: '/workspace/repo',
      gitUrl: null,
    })
    expect(local.response.status).toBe(200)
    expect(local.body).toMatchObject({
      repoType: 'local_path',
      computerId: computer,
      localPath: '/workspace/repo',
      gitUrl: null,
    })

    const git = await rpc('repo/update', {
      id: 'switchable',
      repoType: 'git',
      localPath: null,
      gitUrl: 'https://example.test/next.git',
    })
    expect(git.response.status).toBe(200)
    expect(git.body).toMatchObject({ repoType: 'git', localPath: null })

    const immutable = await rpc('repo/update', { id: 'switchable', computerId: 'other' })
    expect(immutable.response.status).toBe(409)
    expect(immutable.body.code).toBe('ImmutableField')
  })
})

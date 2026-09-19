import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let database: ServerDatabase
let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'legacy-behavior-'))
  target = await openTestDatabase('legacy_behavior')
  database = target.database
  humanToken = await seedHumanSession(database, 'legacy-behavior')
  const app = buildApp({
    deps: createServerDependencies(database, {
      daemonTransport: createTestDaemonTransport(database),
      publicUrl: 'https://center.example.test',
      attachmentDir: join(root, 'attachments'),
    }),
    router: createRouter(),
  })
  server = createServer(toNodeHandler(app))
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

async function createGitRepo(name = 'Repo', extra: Record<string, unknown> = {}) {
  const result = await rpc('repo/create', {
    name,
    repoType: 'git',
    gitUrl: `git@example.com:${encodeURIComponent(name)}.git`,
    ...extra,
  })
  expect(result.response.status).toBe(200)
  return result.body
}

describe('legacy center API behavior', () => {
  it('requires concrete Provider models and Agent model IDs', async () => {
    expect(
      (
        await rpc('modelProvider/create', {
          name: 'Empty provider',
          apiKey: 'secret',
          openaiUrl: 'https://provider.example.test/v1',
          models: [],
        })
      ).body.code,
    ).toBe('InvalidParams')

    const provider = await rpc('modelProvider/create', {
      name: 'Concrete provider',
      apiKey: 'secret',
      openaiUrl: 'https://provider.example.test/v1',
      models: [{ id: 'model-a' }],
    })
    const computer = await rpc('computer/create', { name: 'Concrete model computer' })
    expect(
      (
        await rpc('agent/create', {
          name: 'Missing model agent',
          computerId: computer.body.computerId,
          runtimeType: 'claude',
          providerId: provider.body.id,
          modelApi: 'openai.chat',
          modelId: null,
        })
      ).body.code,
    ).toBe('InvalidParams')
  })

  it('returns provider model choices while keeping the API key out of list responses', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'Fixture provider provider',
      apiKey: '  secret  ',
      openaiUrl: 'https://provider.example.test/v1',
      isSupportResponsesApi: true,
      models: [{ id: ' model-a[1m] ' }, { id: 'model-a[1m]' }],
      order: 2,
    })
    expect(created.response.status).toBe(200)
    expect(created.body).toMatchObject({
      apiKey: 'secret',
      hasApiKey: true,
      models: [{ id: 'model-a[1m]' }],
      modelApis: ['openai.chat', 'openai.responses'],
    })

    const list = await rpc('modelProvider/list')
    expect(list.body).toEqual({
      items: [
        {
          id: 1,
          name: 'Fixture provider provider',
          modelApis: ['openai.chat', 'openai.responses'],
          models: [{ id: 'model-a[1m]' }],
          order: 2,
          createdAt: expect.any(Number),
          updatedAt: expect.any(Number),
        },
      ],
    })

    const updated = await rpc('modelProvider/update', {
      id: 1,
      apiKey: ' next ',
      models: [{ id: 'model-b' }],
    })
    expect(updated.body).toMatchObject({ hasApiKey: true, models: [{ id: 'model-b' }] })
    expect(updated.body.apiKey).toBe('next')
    expect((await rpc('modelProvider/get', { id: 1 })).body.apiKey).toBe('next')
  })

  it('uses legacy Credential Summary/Detail shapes and createdAt-desc ordering', async () => {
    await target.client.query(`
      INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES
        (1,'Fixture repo','git','git@example.com:fixture.git',1,1);
      INSERT INTO "credentials" ("id","name","description","instructions","envText","repoId","createdAt","updatedAt") VALUES
        (4,'Older','','','',1,10,10),
        (5,'Newer','','','TOKEN=x',1,20,20);
      INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES
        (5,'b.txt','hello','utf8',5,21,22);
    `)
    await target.syncIdentities()

    const list = (await rpc('credential/list')).body.items as Record<string, unknown>[]
    expect(list.map((item) => item.id)).toEqual([5, 4])
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(
      [
        'id',
        'name',
        'description',
        'instructions',
        'envConfigured',
        'repoId',
        'autoMaterialize',
        'files',
        'createdAt',
        'updatedAt',
      ].sort(),
    )
    expect(list[0]).toMatchObject({
      envConfigured: true,
      files: [
        {
          id: expect.any(Number),
          name: 'b.txt',
          contentEncoding: 'utf8',
          sizeBytes: 5,
          createdAt: 21,
          updatedAt: 22,
        },
      ],
    })
    expect(JSON.stringify(list)).not.toContain('TOKEN=x')
    expect(JSON.stringify(list)).not.toContain('hello')

    const detail = (await rpc('credential/get', { id: 5 })).body
    const detailFiles = detail.files as Record<string, unknown>[]
    expect(Object.keys(detailFiles[0] ?? {}).sort()).toEqual(
      ['id', 'name', 'content', 'contentEncoding', 'sizeBytes', 'createdAt', 'updatedAt'].sort(),
    )
    expect(detail).toMatchObject({ envText: 'TOKEN=x', files: [{ content: 'hello' }] })

    const created = await rpc('credential/create', {
      name: 'Created',
      repoId: 1,
      envText: 'SECRET=y',
      files: [{ name: 'a.txt', content: 'secret-file', contentEncoding: 'utf8' }],
    })
    expect(created.response.status).toBe(200)
    expect(created.body.envConfigured).toBe(true)
    expect(created.body).not.toHaveProperty('envText')
    expect((created.body.files as Record<string, unknown>[])[0]).not.toHaveProperty('content')

    const updated = await rpc('credential/update', { id: created.body.id, name: 'Renamed' })
    expect(updated.body.name).toBe('Renamed')
    expect(updated.body).not.toHaveProperty('envText')
  })

  it('preserves unchanged credential file identity and counts strict base64 decoded bytes', async () => {
    const ownerRepo = await rpc('repo/create', {
      name: 'Binary credential repo',
      repoType: 'git',
      gitUrl: 'git@example.com:binary-credential.git',
    })
    await rpc('credential/create', {
      name: 'Binary credential',
      repoId: ownerRepo.body.id,
      files: [
        { name: 'same.bin', content: 'AQID', contentEncoding: 'base64' },
        { name: 'remove.txt', content: 'x', contentEncoding: 'utf8' },
      ],
    })
    const before = (await target.one(
      `SELECT "id","credentialId","name","content","contentEncoding","sizeBytes"::float8 AS "sizeBytes","createdAt"::float8 AS "createdAt","updatedAt"::float8 AS "updatedAt" FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='same.bin'`,
    )) as Record<string, unknown>
    expect(before.sizeBytes).toBe(3)
    await target.client.query(
      'UPDATE "credentialFiles" SET "createdAt"=10,"updatedAt"=11 WHERE "credentialId"=1',
    )

    await rpc('credential/update', {
      id: 1,
      files: [
        { name: 'same.bin', content: 'AQID', contentEncoding: 'base64' },
        { name: 'new.txt', content: '你好', contentEncoding: 'utf8' },
      ],
    })
    const unchanged = (await target.one(
      `SELECT "id","credentialId","name","content","contentEncoding","sizeBytes"::float8 AS "sizeBytes","createdAt"::float8 AS "createdAt","updatedAt"::float8 AS "updatedAt" FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='same.bin'`,
    )) as Record<string, unknown>
    expect(unchanged).toMatchObject({ id: before.id, createdAt: 10, updatedAt: 11, sizeBytes: 3 })
    expect(
      await target.one(
        `SELECT "sizeBytes"::float8 AS "sizeBytes" FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='new.txt'`,
      ),
    ).toEqual({ sizeBytes: 6 })
    expect(
      await target.one(
        `SELECT 1 FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='remove.txt'`,
      ),
    ).toBeUndefined()

    await rpc('credential/update', {
      id: 1,
      files: [{ name: 'same.bin', content: 'BAUG', contentEncoding: 'base64' }],
    })
    const changed = (await target.one(
      `SELECT "id","credentialId","name","content","contentEncoding","sizeBytes"::float8 AS "sizeBytes","createdAt"::float8 AS "createdAt","updatedAt"::float8 AS "updatedAt" FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='same.bin'`,
    )) as Record<string, unknown>
    expect(changed.id).toBe(before.id)
    expect(changed.createdAt).toBe(10)
    expect(Number(changed.updatedAt)).toBeGreaterThan(11)
    expect(changed.sizeBytes).toBe(3)

    await rpc('credential/update', { id: 1, name: 'renamed' })
    expect(
      await target.one(
        `SELECT "id" FROM "credentialFiles" WHERE "credentialId"=1 AND "name"='same.bin'`,
      ),
    ).toEqual({ id: before.id })
    await rpc('credential/update', { id: 1, files: [] })
    expect(
      await target.one(
        'SELECT count(*)::int AS count FROM "credentialFiles" WHERE "credentialId"=1',
      ),
    ).toEqual({ count: 0 })
  })

  it('restores legacy Credential validation and rejects empty update', async () => {
    expect((await rpc('credential/update', { id: 999999 })).body.code).toBe('InvalidParams')
    expect((await rpc('credential/update', { id: 999999, name: 'x' })).body.code).toBe(
      'ObjectNotFound',
    )
    const ownerRepo = await rpc('repo/create', {
      name: 'Validation repo',
      repoType: 'git',
      gitUrl: 'git@example.com:validation.git',
    })
    await rpc('credential/create', {
      name: 'Fixture credential cred',
      repoId: ownerRepo.body.id,
      envText: ' A=  value  \n',
    })
    expect((await rpc('credential/get', { id: 1 })).body.envText).toBe(' A=  value  \n')
    const badId = await rpc('credential/create', { name: '   ', repoId: ownerRepo.body.id })
    expect(badId.response.status).toBe(400)
    expect(badId.body.code).toBe('InvalidParams')
    const empty = await rpc('credential/update', { id: 2 })
    expect(empty.response.status).toBe(400)
    expect(empty.body.code).toBe('InvalidParams')

    for (const files of [
      [{ name: '../bad', content: 'x', contentEncoding: 'utf8' }],
      [
        { name: 'dup', content: 'x', contentEncoding: 'utf8' },
        { name: 'dup', content: 'y', contentEncoding: 'utf8' },
      ],
      [{ name: 'bad64', content: 'AQI', contentEncoding: 'base64' }],
    ]) {
      const result = await rpc('credential/update', { id: 1, files })
      expect(result.response.status).toBe(400)
      expect(result.body.code).toBe('InvalidParams')
    }

    const tooMany = Array.from({ length: 33 }, (_, i) => ({
      name: `f${i}`,
      content: '',
      contentEncoding: 'utf8',
    }))
    expect((await rpc('credential/update', { id: 1, files: tooMany })).response.status).toBe(400)
    expect(
      (
        await rpc('credential/update', {
          id: 1,
          envText: 'x'.repeat(100 * 1024 + 1),
        })
      ).response.status,
    ).toBe(400)
  })

  it('projects canonical comment event types into exact CommentRow fields and create returns the row', async () => {
    const repo = await createGitRepo()
    const task = (await rpc('task/create', { repoId: repo.id, title: 'Task' })).body
    const taskId = Number(task.id)
    await target.client.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorId","authorType","authorTaskId","createdAt","content","workflowAction","oldStage","newStage") VALUES
        ($1,'comment',NULL,'human',NULL,10,'plain',NULL,NULL,NULL),
        ($1,'auto_follow_up',NULL,'system',NULL,11,'',NULL,NULL,NULL),
        ($1,'workflow_action',NULL,'human',$1,14,'approved','approve-proposal','discussing','developing')`,
      [taskId],
    )

    const items = (await rpc('comment/list', { taskId })).body.items as Record<string, unknown>[]
    expect(items.map((item) => item.content)).toEqual(['plain', '', 'approved'])
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(
        [
          'id',
          'repoId',
          'taskId',
          'authorId',
          'authorDisplayName',
          'authorType',
          'content',
          'createdAt',
          'pullRequestLinks',
          'fileAccessPaths',
        ].sort(),
      )
      expect(item.repoId).toBe(repo.id)
      expect(item.pullRequestLinks).toEqual([])
    }

    const afterStage = (await rpc('comment/list', { taskId, afterEventId: Number(items[1]?.id) }))
      .body.items as Record<string, unknown>[]
    expect(afterStage.map((item) => item.content)).toEqual(['approved'])

    const created = await rpc('comment/create', { taskId, content: 'created' })
    expect(created.response.status).toBe(200)
    expect(Object.keys(created.body).sort()).toEqual(
      [
        'id',
        'repoId',
        'taskId',
        'authorId',
        'authorDisplayName',
        'authorType',
        'content',
        'createdAt',
        'pullRequestLinks',
        'fileAccessPaths',
      ].sort(),
    )
    expect(created.body).toMatchObject({
      repoId: repo.id,
      taskId,
      content: 'created',
      pullRequestLinks: [],
    })

    await target.client.query(`UPDATE "tasks" SET "workflowStage"='discussing' WHERE "id"=$1`, [
      taskId,
    ])
    const workflow = await rpc('comment/create', {
      taskId,
      content: 'approved by boss',
      workflowAction: 'approve-proposal',
    })
    expect(workflow.response.status).toBe(200)
    expect(Object.keys(workflow.body).sort()).toEqual(
      [
        'id',
        'repoId',
        'taskId',
        'authorId',
        'authorDisplayName',
        'authorType',
        'content',
        'createdAt',
        'pullRequestLinks',
        'fileAccessPaths',
        'workflowAction',
        'oldStage',
        'newStage',
      ].sort(),
    )
    expect(workflow.body).toMatchObject({
      repoId: repo.id,
      taskId,
      content: 'approved by boss',
      pullRequestLinks: [],
      workflowAction: 'approve-proposal',
      oldStage: 'discussing',
      newStage: 'developing',
    })
  })

  it('derives repo list sources, validates git URLs, and defaults null branches to main', async () => {
    const created = await createGitRepo('repo', {
      branch: null,
      initSh: null,
      workdirCacheJson: '{}',
    })
    expect(created.branch).toBe('main')
    await target.client.query('UPDATE "repos" SET "branch"=NULL WHERE "id"=$1', [created.id])
    expect((await rpc('repo/get', { id: created.id })).body.branch).toBe('main')

    const list = (await rpc('repo/list')).body.items as Record<string, unknown>[]
    expect(list.find((item) => item.id === created.id)).toMatchObject({
      id: created.id,
      branch: 'main',
      initSource: 'repo_file',
      workdirCacheSource: 'database',
    })
    expect((await rpc('repo/update', { id: created.id, branch: 'dev' })).body.branch).toBe('dev')
    expect((await rpc('repo/update', { id: created.id, description: 'kept' })).body.branch).toBe(
      'dev',
    )
    expect((await rpc('repo/update', { id: created.id, branch: null })).body.branch).toBe('main')

    const allowedUrls = [
      '/tmp/repo',
      'https://example.com/repo.git',
      'http://example.com/repo.git',
      'git@example.com:repo.git',
      'ssh://example.com/repo.git',
      'git://example.com/repo.git',
      'file:///tmp/repo',
    ]
    for (const [index, gitUrl] of allowedUrls.entries())
      expect((await createGitRepo(`zallowed${index}`, { gitUrl })).id).toEqual(expect.any(Number))

    const computer = (await rpc('computer/create', { name: 'Local' })).body.computerId
    expect(
      (
        await rpc('repo/create', {
          name: 'Fixture repo zlocal',

          repoType: 'local_path',
          computerId: computer,
          localPath: '/tmp/local',
        })
      ).response.status,
    ).toBe(200)

    await createGitRepo('zsource1', { initSh: 'x', workdirCacheJson: null })
    await createGitRepo('zsource2', { initSh: null, workdirCacheJson: 'x' })
    await createGitRepo('zsource3', { initSh: 'x', workdirCacheJson: 'x' })
    const sources = (await rpc('repo/list')).body.items as Record<string, unknown>[]
    expect(
      sources
        .filter((item) => String(item.name).startsWith('zsource'))
        .map((item) => [item.name, item.initSource, item.workdirCacheSource]),
    ).toEqual([
      ['zsource1', 'database', 'repo_file'],
      ['zsource2', 'repo_file', 'database'],
      ['zsource3', 'database', 'database'],
    ])

    for (const gitUrl of ['ext::sh -c bad', 'ftp://example/repo.git', '-uploader']) {
      const invalid = await rpc('repo/create', {
        name: `bad${gitUrl.length}`,
        repoType: 'git',
        gitUrl,
      })
      expect(invalid.response.status).toBe(400)
      expect(invalid.body.code).toBe('InvalidParams')
    }
  })

  it('filters task lists and projects only Markdown AST credential/repo mentions on create', async () => {
    const repo = await createGitRepo('repo')
    await target.client.query(
      `INSERT INTO "repos" ("id","name","repoType","gitUrl","branch","allowInitScript","createdAt","updatedAt") VALUES (2,'Repo 2','systemTest',NULL,NULL,false,1,1)`,
    )
    const normal = await rpc('task/create', {
      repoId: repo.id,
      title: 'Normal',
      description: [
        'bare mention://credential/bare',
        '`[code](mention://credential/code)`',
        '```md\n[fenced](mention://repo/fenced)\n```',
        '[credential](mention://credential/2?x=1)',
        '- [repo](mention://repo/2?source=x)',
        '[duplicate](mention://credential/2)',
        '[agent](mention://agent/1)',
      ].join('\n'),
      isRecurring: false,
    })
    const recurring = await rpc('task/create', {
      repoId: repo.id,
      title: 'Recurring',
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now() + 60_000,
    })
    await target.client.query(
      `INSERT INTO "tasks" ("id","repoId","title","description","status","createdAt","updatedAt","isRecurring","recurringAgentIds","credentialIds","referencedRepoIds") VALUES (999,2,'Hidden','','open',1,1,false,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb)`,
    )

    expect(normal.body).toMatchObject({
      credentialIds: [2],
      referencedRepoIds: [2],
    })
    expect(
      (
        (await rpc('task/list', { isRecurring: false })).body.items as Record<string, unknown>[]
      ).map((item) => item.id),
    ).toEqual([normal.body.id])
    expect(
      ((await rpc('task/list', { isRecurring: true })).body.items as Record<string, unknown>[]).map(
        (item) => item.id,
      ),
    ).toEqual([recurring.body.id])
    expect(JSON.stringify((await rpc('task/list')).body)).not.toContain('hidden')

    await rpc('task/close', { id: normal.body.id })
    expect(
      (
        (await rpc('task/list', { status: 'closed', isRecurring: false })).body.items as Record<
          string,
          unknown
        >[]
      ).map((item) => item.id),
    ).toEqual([normal.body.id])
    expect(
      (
        (await rpc('task/list', { status: 'open', isRecurring: false })).body.items as Record<
          string,
          unknown
        >[]
      ).map((item) => item.id),
    ).toEqual([])
  })

  it('returns canonical task events while enriching Markdown PR links', async () => {
    const repo = await createGitRepo()
    const taskId = Number((await rpc('task/create', { repoId: repo.id, title: 'Task' })).body.id)
    await target.client.query(
      `INSERT INTO "taskEvents" ("taskId","type","authorType","createdAt","content","workflowAction","oldStage","newStage") VALUES
        ($1,'comment','human',10,'plain',NULL,NULL,NULL),
        ($1,'auto_follow_up','system',11,'follow up',NULL,NULL,NULL),
        ($1,'pull_request_merged','system',12,'[PR](https://github.com/acme/repo/pull/42)',NULL,NULL,NULL),
        ($1,'workflow_action','human',13,'visible','approve-proposal','discussing','developing')`,
      [taskId],
    )

    const items = (await rpc('task/getEvents', { taskId, afterEventId: 0 })).body.items as Record<
      string,
      unknown
    >[]
    expect(items.map((item) => item.type)).toEqual([
      'task_created',
      'comment',
      'auto_follow_up',
      'pull_request_merged',
      'workflow_action',
    ])
    expect(items[4]?.content).toBe('visible')
    expect(items[3]?.pullRequestLinks).toMatchObject([
      { canonicalUrl: 'https://github.com/acme/repo/pull/42' },
    ])
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string
let database: ServerDatabase
let server: Server
let base: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'legacy-behavior-'))
  database = openDatabase(join(root, 'server.db'))
  const app = buildApp({
    deps: createServerDependencies(database, {
      publicUrl: 'https://center.example.test',
      attachmentDir: join(root, 'attachments'),
    }),
    router: createRouter(),
    version: 'test',
  })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  database.close()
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

const sqlite = () => database.sqlite

async function createGitRepo(id = 'repo', extra: Record<string, unknown> = {}) {
  const result = await rpc('repo/create', {
    id,
    repoType: 'git',
    gitUrl: `git@example.com:${id}.git`,
    ...extra,
  })
  expect(result.response.status).toBe(200)
  return result.body
}

describe('legacy center API behavior', () => {
  it('returns complete provider list rows and trims provider env values on create/update', async () => {
    const created = await rpc('modelProvider/create', {
      id: 'provider',
      env: { API_KEY: '  secret  ', ' KEY ': ' value ' },
      order: 2,
    })
    expect(created.response.status).toBe(200)
    expect(created.body.env).toEqual({ API_KEY: 'secret', ' KEY ': 'value' })

    const list = await rpc('modelProvider/list')
    expect(list.body).toEqual({
      items: [
        {
          id: 'provider',
          env: { API_KEY: 'secret', ' KEY ': 'value' },
          order: 2,
          createdAt: expect.any(Number),
          updatedAt: expect.any(Number),
        },
      ],
    })

    const updated = await rpc('modelProvider/update', {
      id: 'provider',
      env: { API_KEY: ' next ' },
    })
    expect(updated.body.env).toEqual({ API_KEY: 'next' })
  })

  it('uses legacy Credential Summary/Detail shapes and createdAt-desc ordering', async () => {
    sqlite().prepare("INSERT INTO credentials VALUES('older','Older','','','',10,10)").run()
    sqlite().prepare("INSERT INTO credentials VALUES('newer','Newer','','','TOKEN=x',20,20)").run()
    sqlite()
      .prepare(
        "INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES('newer','b.txt','hello','utf8',5,21,22)",
      )
      .run()

    const list = (await rpc('credential/list')).body.items as Record<string, unknown>[]
    expect(list.map((item) => item.id)).toEqual(['newer', 'older'])
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(
      [
        'id',
        'name',
        'description',
        'instructions',
        'envConfigured',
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

    const detail = (await rpc('credential/get', { id: 'newer' })).body
    const detailFiles = detail.files as Record<string, unknown>[]
    expect(Object.keys(detailFiles[0] ?? {}).sort()).toEqual(
      ['id', 'name', 'content', 'contentEncoding', 'sizeBytes', 'createdAt', 'updatedAt'].sort(),
    )
    expect(detail).toMatchObject({ envText: 'TOKEN=x', files: [{ content: 'hello' }] })

    const created = await rpc('credential/create', {
      id: 'created',
      envText: 'SECRET=y',
      files: [{ name: 'a.txt', content: 'secret-file', contentEncoding: 'utf8' }],
    })
    expect(created.response.status).toBe(200)
    expect(created.body.envConfigured).toBe(true)
    expect(created.body).not.toHaveProperty('envText')
    expect((created.body.files as Record<string, unknown>[])[0]).not.toHaveProperty('content')

    const updated = await rpc('credential/update', { id: 'created', name: 'Renamed' })
    expect(updated.body.name).toBe('Renamed')
    expect(updated.body).not.toHaveProperty('envText')
  })

  it('preserves unchanged credential file identity and counts strict base64 decoded bytes', async () => {
    await rpc('credential/create', {
      id: 'cred',
      files: [
        { name: 'same.bin', content: 'AQID', contentEncoding: 'base64' },
        { name: 'remove.txt', content: 'x', contentEncoding: 'utf8' },
      ],
    })
    const before = sqlite()
      .prepare("SELECT * FROM credentialFiles WHERE credentialId='cred' AND name='same.bin'")
      .get() as Record<string, unknown>
    expect(before.sizeBytes).toBe(3)
    sqlite()
      .prepare("UPDATE credentialFiles SET createdAt=10,updatedAt=11 WHERE credentialId='cred'")
      .run()

    await rpc('credential/update', {
      id: 'cred',
      files: [
        { name: 'same.bin', content: 'AQID', contentEncoding: 'base64' },
        { name: 'new.txt', content: '你好', contentEncoding: 'utf8' },
      ],
    })
    const unchanged = sqlite()
      .prepare("SELECT * FROM credentialFiles WHERE credentialId='cred' AND name='same.bin'")
      .get() as Record<string, unknown>
    expect(unchanged).toMatchObject({ id: before.id, createdAt: 10, updatedAt: 11, sizeBytes: 3 })
    expect(
      sqlite()
        .prepare(
          "SELECT sizeBytes FROM credentialFiles WHERE credentialId='cred' AND name='new.txt'",
        )
        .get(),
    ).toEqual({ sizeBytes: 6 })
    expect(
      sqlite()
        .prepare("SELECT 1 FROM credentialFiles WHERE credentialId='cred' AND name='remove.txt'")
        .get(),
    ).toBeUndefined()

    await rpc('credential/update', {
      id: 'cred',
      files: [{ name: 'same.bin', content: 'BAUG', contentEncoding: 'base64' }],
    })
    const changed = sqlite()
      .prepare("SELECT * FROM credentialFiles WHERE credentialId='cred' AND name='same.bin'")
      .get() as Record<string, unknown>
    expect(changed.id).toBe(before.id)
    expect(changed.createdAt).toBe(10)
    expect(Number(changed.updatedAt)).toBeGreaterThan(11)
    expect(changed.sizeBytes).toBe(3)

    await rpc('credential/update', { id: 'cred', name: 'renamed' })
    expect(
      sqlite()
        .prepare("SELECT id FROM credentialFiles WHERE credentialId='cred' AND name='same.bin'")
        .get(),
    ).toEqual({ id: before.id })
    await rpc('credential/update', { id: 'cred', files: [] })
    expect(
      sqlite()
        .prepare("SELECT COUNT(*) AS count FROM credentialFiles WHERE credentialId='cred'")
        .get(),
    ).toEqual({ count: 0 })
  })

  it('restores legacy Credential validation and rejects empty update', async () => {
    expect((await rpc('credential/update', { id: 'missing' })).body.code).toBe('InvalidParams')
    expect((await rpc('credential/update', { id: 'missing', name: 'x' })).body.code).toBe(
      'ObjectNotFound',
    )
    await rpc('credential/create', { id: 'cred', envText: ' A=  value  \n' })
    expect((await rpc('credential/get', { id: 'cred' })).body.envText).toBe(' A=  value  \n')
    const badId = await rpc('credential/create', { id: '.bad' })
    expect(badId.response.status).toBe(400)
    expect(badId.body.code).toBe('InvalidParams')
    const empty = await rpc('credential/update', { id: 'cred' })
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
      const result = await rpc('credential/update', { id: 'cred', files })
      expect(result.response.status).toBe(400)
      expect(result.body.code).toBe('InvalidParams')
    }

    const tooMany = Array.from({ length: 33 }, (_, i) => ({
      name: `f${i}`,
      content: '',
      contentEncoding: 'utf8',
    }))
    expect((await rpc('credential/update', { id: 'cred', files: tooMany })).response.status).toBe(
      400,
    )
    expect(
      (
        await rpc('credential/update', {
          id: 'cred',
          envText: 'x'.repeat(100 * 1024 + 1),
        })
      ).response.status,
    ).toBe(400)
  })

  it('projects canonical comment event types into exact CommentRow fields and create returns the row', async () => {
    await createGitRepo()
    const task = (await rpc('task/create', { repoId: 'repo', title: 'Task' })).body
    const taskId = String(task.id)
    sqlite()
      .prepare(
        `INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content,workflowAction,oldStage,newStage)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(taskId, 'comment', null, 'human', null, 10, 'plain', null, null, null)
    sqlite()
      .prepare(
        `INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content,workflowAction,oldStage,newStage)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(taskId, 'auto_follow_up', null, 'system', null, 11, '', null, null, null)
    sqlite()
      .prepare(
        `INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content,workflowAction,oldStage,newStage)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        taskId,
        'workflow_action',
        'reviewer',
        'agent',
        taskId,
        14,
        'approved',
        'propose',
        'discussing',
        'proposed',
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
          'authorType',
          'content',
          'createdAt',
          'pullRequestLinks',
        ].sort(),
      )
      expect(item.repoId).toBe('repo')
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
        'authorType',
        'content',
        'createdAt',
        'pullRequestLinks',
      ].sort(),
    )
    expect(created.body).toMatchObject({
      repoId: 'repo',
      taskId,
      content: 'created',
      pullRequestLinks: [],
    })

    sqlite().prepare("UPDATE tasks SET workflowStage='proposed' WHERE id=?").run(taskId)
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
        'authorType',
        'content',
        'createdAt',
        'pullRequestLinks',
      ].sort(),
    )
    expect(workflow.body).toMatchObject({
      repoId: 'repo',
      taskId,
      content: 'approved by boss',
      pullRequestLinks: [],
    })
  })

  it('derives repo list sources, validates git URLs, and defaults null branches to main', async () => {
    const created = await createGitRepo('repo', {
      branch: null,
      initSh: null,
      workdirCacheJson: '{}',
    })
    expect(created.branch).toBe('main')
    sqlite().prepare("UPDATE repos SET branch=NULL WHERE id='repo'").run()
    expect((await rpc('repo/get', { id: 'repo' })).body.branch).toBe('main')

    const list = (await rpc('repo/list')).body.items as Record<string, unknown>[]
    expect(list.find((item) => item.id === 'repo')).toMatchObject({
      id: 'repo',
      branch: 'main',
      initSource: 'repo_file',
      workdirCacheSource: 'database',
    })
    expect((await rpc('repo/update', { id: 'repo', branch: 'dev' })).body.branch).toBe('dev')
    expect((await rpc('repo/update', { id: 'repo', description: 'kept' })).body.branch).toBe('dev')
    expect((await rpc('repo/update', { id: 'repo', branch: null })).body.branch).toBe('main')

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
      expect((await createGitRepo(`zallowed${index}`, { gitUrl })).id).toBe(`zallowed${index}`)

    const computer = (await rpc('computer/create', { displayName: 'Local' })).body.computerId
    expect(
      (
        await rpc('repo/create', {
          id: 'zlocal',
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
        .filter((item) => String(item.id).startsWith('zsource'))
        .map((item) => [item.id, item.initSource, item.workdirCacheSource]),
    ).toEqual([
      ['zsource3', 'database', 'database'],
      ['zsource2', 'repo_file', 'database'],
      ['zsource1', 'database', 'repo_file'],
    ])

    for (const gitUrl of ['ext::sh -c bad', 'ftp://example/repo.git', '-uploader']) {
      const invalid = await rpc('repo/create', {
        id: `bad${gitUrl.length}`,
        repoType: 'git',
        gitUrl,
      })
      expect(invalid.response.status).toBe(400)
      expect(invalid.body.code).toBe('InvalidParams')
    }
  })

  it('filters task lists and projects only Markdown AST credential/repo mentions on create', async () => {
    await createGitRepo('repo')
    sqlite()
      .prepare(
        "INSERT INTO repos(id,repoType,gitUrl,branch,allowInitScript,credentialIds,createdAt,updatedAt) VALUES('system','systemTest',NULL,NULL,0,'[]',1,1)",
      )
      .run()
    const normal = await rpc('task/create', {
      repoId: 'repo',
      title: 'Normal',
      description: [
        'bare mention://credential/bare',
        '`[code](mention://credential/code)`',
        '```md\n[fenced](mention://repo/fenced)\n```',
        '[credential](mention://credential/cred%20one?x=1)',
        '- [repo](mention://repo/repo-two?source=x)',
        '[duplicate](mention://credential/cred%20one)',
        '[agent](mention://agent/a)',
      ].join('\n'),
      isRecurring: false,
    })
    const recurring = await rpc('task/create', {
      repoId: 'repo',
      title: 'Recurring',
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now() + 60_000,
    })
    sqlite()
      .prepare(
        "INSERT INTO tasks(id,num,repoId,title,description,status,createdAt,updatedAt,isRecurring,recurringAgentIds,credentialIds,referencedRepoIds) VALUES('hidden',1,'system','Hidden','','open',1,1,0,'[]','[]','[]')",
      )
      .run()

    expect(normal.body).toMatchObject({
      credentialIds: ['cred one'],
      referencedRepoIds: ['repo-two'],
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
    await createGitRepo()
    const taskId = String((await rpc('task/create', { repoId: 'repo', title: 'Task' })).body.id)
    const insert = sqlite().prepare(
      'INSERT INTO taskEvents(taskId,type,authorType,createdAt,content,workflowAction,oldStage,newStage) VALUES(?,?,?,?,?,?,?,?)',
    )
    insert.run(taskId, 'comment', 'human', 10, 'plain', null, null, null)
    insert.run(taskId, 'auto_follow_up', 'system', 11, 'follow up', null, null, null)
    insert.run(
      taskId,
      'pull_request_merged',
      'system',
      12,
      '[PR](https://github.com/acme/repo/pull/42)',
      null,
      null,
      null,
    )
    insert.run(
      taskId,
      'workflow_action',
      'human',
      13,
      'visible',
      'propose',
      'discussing',
      'proposed',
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

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string, db: ServerDatabase, server: Server, base: string, deps: ServerDependencies
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ingress-'))
  db = openDatabase(join(root, 'db'))
  deps = createServerDependencies(db, {
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw 0
  base = `http://127.0.0.1:${a.port}`
})
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  await deps.coordinator.stop()
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, body: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
function fixture() {
  db.sqlite.exec(
    `INSERT INTO computers VALUES('c','C','http://127.0.0.1:1',NULL,1,1);INSERT INTO modelProviders VALUES('p','{"API_KEY":"provider-canary"}',NULL,1,1);INSERT INTO modelProviders VALUES('other-provider','{"API_KEY":"other-provider-canary"}',NULL,1,1);INSERT INTO credentials VALUES('cred','Cred','','','TOKEN=credential-canary',1,1);INSERT INTO credentials VALUES('referenced-only','Referenced','','','TOKEN=referenced-canary',1,1);INSERT INTO credentials VALUES('unreferenced','Unreferenced','','','TOKEN=unreferenced-canary',1,1);INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES('cred','key','file-canary','utf8',11,1,1);INSERT INTO agents VALUES('a','c','Agent','Desc','p','claude','',NULL,1,1);INSERT INTO repos VALUES('r','local_path','c',NULL,NULL,'/canonical/path','Repo',NULL,0,NULL,NULL,'["cred"]',1,1);INSERT INTO repos VALUES('rr','git',NULL,'git:x',NULL,NULL,NULL,NULL,0,NULL,NULL,'["referenced-only"]',1,1);INSERT INTO tasks(id,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(1,'r','Task','Description','open','["a"]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','["rr"]',0,NULL);INSERT INTO tasks(id,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(2,'r','Other','','open','[]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','[]',0,NULL);INSERT INTO sessions VALUES('s',1,'a','c','active',NULL,NULL,NULL,1,1,NULL);INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(1,'comment',NULL,'human',NULL,1,'one');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=1;INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(2,'comment',NULL,'human',NULL,2,'SECRET OTHER');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=2;INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(1,'comment',NULL,'human',NULL,3,'two');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=1;`,
  )
}
describe('daemon ingress', () => {
  it('filters catch-up by task and paginates to a watermark', async () => {
    fixture()
    const first = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 's',
      afterEventId: 0,
      limit: 1,
    })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({ hasMore: true, readThroughEventId: 3 })
    expect(JSON.stringify(first.body)).not.toContain('SECRET OTHER')
    const events = first.body.items as Array<{ id: number; taskId: number }>
    expect(events).toHaveLength(1)
    expect(events[0]?.taskId).toBe(1)
    const second = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 's',
      afterEventId: events[0]?.id ?? 0,
      limit: 10,
    })
    expect(second.body).toMatchObject({ hasMore: false })
    expect(second.body.items).toHaveLength(1)
  })
  it('separates context from scoped materialized secrets', async () => {
    fixture()
    const context = await rpc('daemon/executionContext/get', {
      sessionId: 's',
      taskId: 1,
      agentId: 'a',
      futureExtension: true,
    })
    const text = JSON.stringify(context.body)
    expect(context.response.status).toBe(200)
    expect(text).toContain('/canonical/path')
    expect(text).not.toContain('provider-canary')
    expect(text).not.toContain('credential-canary')
    expect(text).not.toContain('daemonEndpoint')
    expect(text).not.toContain('messageDeliveryScript')
    expect(text).not.toContain('message_delivery_script')
    expect(context.body.agent).toMatchObject({ providerId: 'p' })
    expect(context.body.referencedRepos).toEqual([
      expect.objectContaining({ id: 'rr', credentialIds: ['referenced-only'] }),
    ])
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 's',
          credentialId: 'cred',
          futureExtension: true,
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=credential-canary' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 's',
          providerId: 'p',
          futureExtension: true,
        })
      ).body,
    ).toMatchObject({ env: { API_KEY: 'provider-canary' } })
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 's',
          credentialId: 'referenced-only',
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=referenced-canary' })
    const mismatchedClaims = await rpc('daemon/executionContext/get', {
      sessionId: 's',
      taskId: 2,
      agentId: 'other-agent',
    })
    expect(mismatchedClaims.response.status).toBe(200)
    expect(mismatchedClaims.body).toMatchObject({
      session: { taskId: 1, agentId: 'a' },
      task: { id: 1 },
      agent: { id: 'a' },
    })
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 's',
          credentialId: 'unreferenced',
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=unreferenced-canary' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 's',
          providerId: 'other-provider',
        })
      ).body,
    ).toMatchObject({ env: { API_KEY: 'other-provider-canary' } })
  })

  it('projects only capacity-active memories into execution context in stable ID order', async () => {
    fixture()
    const insert = db.sqlite.prepare(
      `INSERT INTO agentMemories(
        agentId,content,maintainedBy,createdTaskId,lastUsedTaskId,
        lastActivatedAt,createdAt,updatedAt,deletedAt
      ) VALUES('a',?,'human',NULL,NULL,?,?,?,?)`,
    )
    const oldActiveId = Number(insert.run('old active', 100, 100, 100, null).lastInsertRowid)
    const overflowId = Number(insert.run('x'.repeat(8_001), 300, 300, 300, null).lastInsertRowid)
    const newActiveId = Number(insert.run('new active', 200, 200, 200, null).lastInsertRowid)
    insert.run('forgotten', 400, 400, 400, 500)

    const context = await rpc('daemon/executionContext/get', {
      sessionId: 's',
      taskId: 1,
      agentId: 'a',
    })

    expect(context.response.status).toBe(200)
    expect(context.body.memories).toEqual([
      expect.objectContaining({ id: oldActiveId, content: 'old active' }),
      expect.objectContaining({ id: newActiveId, content: 'new active' }),
    ])
    expect(
      (context.body.memories as Array<{ id: number }>).map((memory) => memory.id),
    ).not.toContain(overflowId)
    expect(JSON.stringify(context.body.memories)).not.toContain('forgotten')
  })
  it('uploads and downloads exact session-task bytes', async () => {
    fixture()
    const bytes = new Uint8Array([0, 255, 1, 2, 3])
    const form = new FormData()
    form.set('sessionId', 's')
    form.set(
      'metadata',
      JSON.stringify({
        filename: 'fixture.bin',
        mediaType: 'application/x-test',
      }),
    )
    form.set('file', new File([bytes], 'ignored'))
    const u = await fetch(`${base}/api/daemon/attachment/upload`, {
      method: 'POST',
      body: form,
    })
    expect(u.status).toBe(200)
    const uploaded = (await u.json()) as Record<string, unknown>
    const d = await fetch(
      `${base}/api/attachment/${String(uploaded.attachmentRef).slice('attachment://'.length)}`,
    )
    expect(d.status).toBe(200)
    expect(d.headers.get('content-type')).toBe('application/x-test')
    expect(d.headers.get('content-length')).toBe(String(bytes.length))
    expect(
      createHash('sha256')
        .update(Buffer.from(await d.arrayBuffer()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(bytes).digest('hex'))
  })
  it('downloads an empty session attachment with canonical zero length', async () => {
    fixture()
    const form = new FormData()
    form.set('sessionId', 's')
    form.set(
      'metadata',
      JSON.stringify({
        filename: 'empty.bin',
        mediaType: 'application/octet-stream',
      }),
    )
    form.set('file', new File([], 'ignored'))
    const uploaded = (await (
      await fetch(`${base}/api/daemon/attachment/upload`, {
        method: 'POST',
        body: form,
      })
    ).json()) as Record<string, unknown>
    const response = await fetch(
      `${base}/api/attachment/${String(uploaded.attachmentRef).slice('attachment://'.length)}`,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-length')).toBe('0')
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })
})

it('serializes statusChanged pulls and leaves projection unchanged on malformed responses', async () => {
  fixture()
  let mode: 'valid' | 'malformed' = 'valid'
  let pulls = 0
  const fake = createServer(async (req, res) => {
    for await (const _ of req) void _
    res.setHeader('content-type', 'application/json')
    if (req.url?.endsWith('/session/status')) {
      pulls++
      res.end(
        mode === 'valid'
          ? JSON.stringify({
              sessions: [
                {
                  sessionId: 's',
                  runtimePresent: true,
                  lastStatus: 'turn_running',
                  workdir: '/runtime/s',
                },
              ],
            })
          : JSON.stringify({
              sessions: [{ sessionId: 's', lastStatus: 'bogus' }],
            }),
      )
    } else res.end(JSON.stringify({ ok: true, computerId: 'c' }))
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const address = fake.address()
  if (!address || typeof address === 'string') throw new Error('missing fake address')
  db.sqlite
    .prepare('UPDATE computers SET daemonEndpoint=? WHERE id=?')
    .run(`http://127.0.0.1:${address.port}`, 'c')
  const published: unknown[] = []
  const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))
  const changed = await rpc('daemon/session/statusChanged', {
    sessionId: 's',
    futureExtension: true,
  })
  expect(changed.response.status).toBe(200)
  expect(changed.body).toEqual({
    status: 'acknowledged',
    sessionId: 's',
    observedStatus: 'turn_running',
  })
  expect(db.sqlite.prepare('SELECT lastStatus FROM sessions WHERE id=?').get('s')).toEqual({
    lastStatus: 'turn_running',
  })
  expect(published).toHaveLength(1)
  mode = 'malformed'
  const before = db.sqlite
    .prepare('SELECT lastStatus,lastStatusAt FROM sessions WHERE id=?')
    .get('s')
  const failed = await rpc('daemon/session/statusChanged', { sessionId: 's' })
  expect(failed.response.status).toBe(502)
  expect(
    db.sqlite.prepare('SELECT lastStatus,lastStatusAt FROM sessions WHERE id=?').get('s'),
  ).toEqual(before)
  expect(published).toHaveLength(1)
  expect(pulls).toBe(2)
  unsubscribe()
  await new Promise<void>((resolve) => fake.close(() => resolve()))
})

it('materializes assets by ID and redacts their secrets from logs', async () => {
  fixture()
  db.sqlite.exec("INSERT INTO credentials VALUES('foreign','Foreign','','','DO_NOT_LOG',1,1)")
  const lines: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  try {
    const foreign = await rpc('daemon/credential/materialize', {
      sessionId: 's',
      credentialId: 'foreign',
    })
    expect(foreign.response.status).toBe(200)
    expect(foreign.body).toMatchObject({ envText: 'DO_NOT_LOG' })
    await rpc('daemon/credential/materialize', {
      sessionId: 's',
      credentialId: 'cred',
    })
    await rpc('daemon/provider/materialize', {
      sessionId: 's',
      providerId: 'p',
    })
  } finally {
    console.log = original
  }
  const output = lines.join('\n')
  expect(output).not.toContain('credential-canary')
  expect(output).not.toContain('provider-canary')
  expect(output).not.toContain('file-canary')
  expect(output).not.toContain('DO_NOT_LOG')
})

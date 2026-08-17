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
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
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
    `INSERT INTO computers VALUES(1,'C','http://127.0.0.1:1',NULL,1,1);INSERT INTO modelProviders VALUES(1,'Provider 1','{"API_KEY":"provider-canary"}',NULL,1,1);INSERT INTO modelProviders VALUES(2,'Provider 2','{"API_KEY":"other-provider-canary"}',NULL,1,1);INSERT INTO credentials VALUES(1,'Cred','','','TOKEN=credential-canary',1,1);INSERT INTO credentials VALUES(2,'Referenced','','','TOKEN=referenced-canary',1,1);INSERT INTO credentials VALUES(3,'Unreferenced','','','TOKEN=unreferenced-canary',1,1);INSERT INTO credentialFiles(credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(1,'key','file-canary','utf8',11,1,1);INSERT INTO agents VALUES(1,1,'Agent','Desc',1,'claude','',NULL,1,1);INSERT INTO repos VALUES(1,'Repo 1','local_path',1,NULL,NULL,'/canonical/path','Repo',NULL,0,NULL,NULL,'[1]',1,1);INSERT INTO repos VALUES(2,'Repo 2','git',NULL,'git:x',NULL,NULL,NULL,NULL,0,NULL,NULL,'[2]',1,1);INSERT INTO tasks(id,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(1,1,'Task','Description','open','[1]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','[2]',0,NULL);INSERT INTO tasks(id,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(2,1,'Other','','open','[]','[]',NULL,NULL,NULL,'[]',1,1,NULL,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','[]',0,NULL);INSERT INTO sessions VALUES(1,1,1,1,'active',NULL,NULL,NULL,1,1,NULL);INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(1,'comment',NULL,'human',NULL,1,'one');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=1;INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(2,'comment',NULL,'human',NULL,2,'SECRET OTHER');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=2;INSERT INTO taskEvents(taskId,type,authorId,authorType,authorTaskId,createdAt,content) VALUES(1,'comment',NULL,'human',NULL,3,'two');UPDATE tasks SET lastEventId=last_insert_rowid() WHERE id=1;`,
  )
}
describe('daemon ingress', () => {
  it('filters catch-up by task and paginates to a watermark', async () => {
    fixture()
    const first = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 1,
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
      sessionId: 1,
      afterEventId: events[0]?.id ?? 0,
      limit: 10,
    })
    expect(second.body).toMatchObject({ hasMore: false })
    expect(second.body.items).toHaveLength(1)
  })
  it('separates context from scoped materialized secrets', async () => {
    fixture()
    const context = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 1,
      agentId: 1,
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
    expect(context.body.agent).toMatchObject({ providerId: 1 })
    expect(context.body.referencedRepos).toEqual([
      expect.objectContaining({ id: 2, credentialIds: [2] }),
    ])
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 1,
          credentialId: 1,
          futureExtension: true,
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=credential-canary' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 1,
          providerId: 1,
          futureExtension: true,
        })
      ).body,
    ).toMatchObject({ env: { API_KEY: 'provider-canary' } })
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 1,
          credentialId: 2,
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=referenced-canary' })
    const mismatchedClaims = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 2,
      agentId: 999,
    })
    expect(mismatchedClaims.response.status).toBe(200)
    expect(mismatchedClaims.body).toMatchObject({
      session: { taskId: 1, agentId: 1 },
      task: { id: 1 },
      agent: { id: 1 },
    })
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 1,
          credentialId: 3,
        })
      ).body,
    ).toMatchObject({ envText: 'TOKEN=unreferenced-canary' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 1,
          providerId: 2,
        })
      ).body,
    ).toMatchObject({ env: { API_KEY: 'other-provider-canary' } })
  })

  it('projects only capacity-active memories into execution context in stable ID order', async () => {
    fixture()
    const insert = db.sqlite.prepare(
      `INSERT INTO memories(
        scope,agentId,repoId,content,maintainedBy,createdTaskId,createdAgentId,lastUsedTaskId,
        usedTaskCount,lastActivatedAt,createdAt,updatedAt,deletedAt
      ) VALUES(?, ?, ?, ?,'human',NULL,NULL,NULL,0,?,?,?,?)`,
    )
    const oldActiveId = Number(
      insert.run('agent', 1, null, 'old active', 100, 100, 100, null).lastInsertRowid,
    )
    const overflowId = Number(
      insert.run('agent', 1, null, 'x'.repeat(8_001), 300, 300, 300, null).lastInsertRowid,
    )
    const newActiveId = Number(
      insert.run('agent', 1, null, 'new active', 200, 200, 200, null).lastInsertRowid,
    )
    const repoActiveId = Number(
      insert.run('repo', null, 1, 'repo active', 150, 150, 150, null).lastInsertRowid,
    )
    insert.run('agent', 1, null, 'forgotten', 400, 400, 400, 500)

    const context = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 1,
      agentId: 1,
    })

    expect(context.response.status).toBe(200)
    expect(context.body.memories).toEqual([
      expect.objectContaining({ id: oldActiveId, scope: 'agent', content: 'old active' }),
      expect.objectContaining({ id: newActiveId, scope: 'agent', content: 'new active' }),
      expect.objectContaining({ id: repoActiveId, scope: 'repo', content: 'repo active' }),
    ])
    expect(
      (context.body.memories as Array<{ id: number }>).map((memory) => memory.id),
    ).not.toContain(overflowId)
    expect(JSON.stringify(context.body.memories)).not.toContain('forgotten')
    expect(context.body.agentMemory).toBe(`<agent_memory scope="agent">
  <memory id="${oldActiveId}" maintained_by="human">
    old active
  </memory>
  <memory id="${newActiveId}" maintained_by="human">
    new active
  </memory>
</agent_memory>
<agent_memory scope="repo">
  <memory id="${repoActiveId}" maintained_by="human">
    repo active
  </memory>
</agent_memory>`)
  })
  it('uploads and downloads exact session-task bytes', async () => {
    fixture()
    const bytes = new Uint8Array([0, 255, 1, 2, 3])
    const form = new FormData()
    form.set('sessionId', 1)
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
    form.set('sessionId', 1)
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
                  sessionId: 1,
                  runtimePresent: true,
                  lastStatus: 'turn_running',
                  workdir: '/runtime/s',
                },
              ],
            })
          : JSON.stringify({
              sessions: [{ sessionId: 1, lastStatus: 'bogus' }],
            }),
      )
    } else res.end(JSON.stringify({ ok: true, computerId: 1 }))
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const address = fake.address()
  if (!address || typeof address === 'string') throw new Error('missing fake address')
  db.sqlite
    .prepare('UPDATE computers SET daemonEndpoint=? WHERE id=?')
    .run(`http://127.0.0.1:${address.port}`, 1)
  const published: unknown[] = []
  const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))
  const changed = await rpc('daemon/session/statusChanged', {
    sessionId: 1,
    futureExtension: true,
  })
  expect(changed.response.status).toBe(200)
  expect(changed.body).toEqual({
    status: 'acknowledged',
    sessionId: 1,
    observedStatus: 'turn_running',
  })
  expect(db.sqlite.prepare('SELECT lastStatus FROM sessions WHERE id=?').get(1)).toEqual({
    lastStatus: 'turn_running',
  })
  expect(published).toHaveLength(1)
  mode = 'malformed'
  const before = db.sqlite.prepare('SELECT lastStatus,lastStatusAt FROM sessions WHERE id=?').get(1)
  const failed = await rpc('daemon/session/statusChanged', { sessionId: 1 })
  expect(failed.response.status).toBe(502)
  expect(
    db.sqlite.prepare('SELECT lastStatus,lastStatusAt FROM sessions WHERE id=?').get(1),
  ).toEqual(before)
  expect(published).toHaveLength(1)
  expect(pulls).toBe(2)
  unsubscribe()
  await new Promise<void>((resolve) => fake.close(() => resolve()))
})

it('materializes assets by ID and redacts their secrets from logs', async () => {
  fixture()
  db.sqlite.exec("INSERT INTO credentials VALUES(4,'Foreign','','','DO_NOT_LOG',1,1)")
  const lines: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  try {
    const foreign = await rpc('daemon/credential/materialize', {
      sessionId: 1,
      credentialId: 4,
    })
    expect(foreign.response.status).toBe(200)
    expect(foreign.body).toMatchObject({ envText: 'DO_NOT_LOG' })
    await rpc('daemon/credential/materialize', {
      sessionId: 1,
      credentialId: 1,
    })
    await rpc('daemon/provider/materialize', {
      sessionId: 1,
      providerId: 1,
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

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let server: Server
let base: string
let deps: ServerDependencies
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ingress-'))
  target = await openTestDatabase('daemon_ingress')
  db = target.database
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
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
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, body: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Computer ${computerToken}` },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}
async function fixture() {
  await target.client.query(`
    INSERT INTO "computers" ("id","ownerUserId","name","daemonEndpoint","computerToken","deletedAt","createdAt","updatedAt") VALUES (1,1,'C','http://127.0.0.1:1','${computerToken}',NULL,1,1);
    INSERT INTO "modelProviders" ("id","ownerUserId","name","apiKey","anthropicUrl","models","order","createdAt","updatedAt") VALUES (1,1,'Provider 1','provider-canary','https://provider-1.test','[]'::jsonb,NULL,1,1),(2,1,'Provider 2','other-provider-canary','https://provider-2.test','[]'::jsonb,NULL,1,1);
    INSERT INTO "credentials" ("id","name","description","instructions","envText","repoId","createdAt","updatedAt") VALUES (1,'Cred','','','TOKEN=credential-canary',1,1,1),(2,'Referenced','','','TOKEN=referenced-canary',2,1,1),(3,'Unreferenced','','','TOKEN=unreferenced-canary',2,1,1);
    INSERT INTO "credentialRepos" ("credentialId","repoId","autoMaterialize","createdAt","updatedAt") VALUES (1,1,true,1,1),(2,2,true,1,1),(3,2,false,1,1);
    INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (1,'key','file-canary','utf8',11,1,1);
    INSERT INTO "agents" ("id","computerId","memoryPoolId","name","description","providerId","runtimeType","builtinModel","modelApi","order","createdAt","updatedAt") VALUES (1,1,1,'Agent','Desc',1,'claude','','anthropic.messages',NULL,1,1);
    INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","branch","localPath","description","subdirectory","allowInitScript","initSh","workdirCacheJson","createdAt","updatedAt") VALUES (1,'Repo 1','local_path',1,NULL,NULL,'/canonical/path','Repo',NULL,false,NULL,'{"version":1,"entries":[]}',1,1),(2,'Repo 2','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","pausedAgentIds","executorAgentId","reviewerAgentId","lastEventId","relatedIds","createdAt","updatedAt","closedAt","isRecurring","recurrenceRule","dtstart","lastTriggeredAt","recurringAgentIds","nextRunAt","workflowStage","privilegedMode","credentialIds","referencedRepoIds","autoFollowUpEnabled","autoFollowUpLastActivityAt") VALUES (1,1,'Task','Description','open','[1]'::jsonb,'[]'::jsonb,NULL,NULL,3,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[2]'::jsonb,false,NULL),(2,1,'Other','','open','[]'::jsonb,'[]'::jsonb,NULL,NULL,2,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[]'::jsonb,false,NULL);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","lastStatus","lastStatusAt","createdAt","updatedAt","desiredEndedAt") VALUES (1,1,1,1,'active',NULL,NULL,NULL,1,1,NULL);
    INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","authorTaskId","createdAt","content") VALUES (1,1,'comment',NULL,'human',NULL,1,'one'),(2,2,'comment',NULL,'human',NULL,2,'SECRET OTHER'),(3,1,'comment',NULL,'human',NULL,3,'two');
  `)
}
describe('daemon ingress', () => {
  it('returns a minimal Session binding after the historical Agent leaves current membership', async () => {
    await fixture()
    await target.client.query(
      `UPDATE "tasks" SET "agentIds" = '[]'::jsonb, "pausedAgentIds" = '[1]'::jsonb WHERE "id" = 1`,
    )

    const binding = await rpc('daemon/session/binding/get', {
      sessionId: 1,
      futureExtension: true,
    })

    expect(binding.response.status).toBe(200)
    expect(binding.body).toEqual({ sessionId: 1, taskId: 1, agentId: 1, computerId: 1 })
    expect(JSON.stringify(binding.body)).not.toContain('provider-canary')
    expect(JSON.stringify(binding.body)).not.toContain('/canonical/path')
  })

  it('filters catch-up by task and paginates to a watermark', async () => {
    await fixture()
    const first = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 1,
      afterEventId: 0,
      limit: 1,
    })
    expect(first.response.status).toBe(200)
    expect(first.body).toMatchObject({
      hasMore: true,
      // readThroughEventId 是本批实际末条：hasMore 页不再声明任务最终水位
      readThroughEventId: 1,
    })
    expect(first.body.agentIdentities).toEqual([{ id: 1, name: 'Agent' }])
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
    expect(second.body).toMatchObject({ readThroughEventId: 3 })
  })

  it('keeps catch-up available when a comment mentions a missing Agent', async () => {
    await fixture()
    await target.client.query(
      `UPDATE "taskEvents" SET "content"='[@Missing](mention://agent/999999) help' WHERE "id"=1`,
    )

    const result = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 1,
      afterEventId: 0,
      limit: 1,
    })

    expect(result.response.status).toBe(200)
    expect(result.body.agentIdentities).toEqual([{ id: 1, name: 'Agent' }])
    expect(result.body.items).toHaveLength(1)
  })
  it('separates context from scoped materialized secrets', async () => {
    await fixture()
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
    expect(context.body.repo).toMatchObject({
      workdirCacheJson: '{"version":1,"entries":[]}',
    })
    // 被引用库不再隐式带入凭证。
    expect(context.body.referencedRepos).toEqual([
      expect.objectContaining({ id: 2, credentialIds: [] }),
    ])
    const materializedCredential = await rpc('daemon/credential/materialize', {
      sessionId: 1,
      credentialId: 1,
      futureExtension: true,
    })
    expect(materializedCredential.body).toMatchObject({
      credentialId: 1,
      name: 'Cred',
      instructions: '',
      envKeys: ['TOKEN'],
      envText: 'TOKEN=credential-canary',
    })
    await target.client.query('UPDATE "credentials" SET "deletedAt"=2,"envText"=\'\' WHERE "id"=1')
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 1,
          credentialId: 1,
        })
      ).body,
    ).toMatchObject({ code: 'ObjectNotFound' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 1,
          providerId: 1,
          futureExtension: true,
        })
      ).body,
    ).toMatchObject({
      providerId: 1,
      apiKey: 'provider-canary',
      baseUrl: 'https://provider-1.test',
      modelId: null,
      modelApi: 'anthropic.messages',
      reasoningEffort: null,
    })
    // 凭证 2 属于 repo 2、未共享给任务库 repo 1：即使被引用库提到也不再物化。
    expect(
      (
        await rpc('daemon/credential/materialize', {
          sessionId: 1,
          credentialId: 2,
        })
      ).body,
    ).toMatchObject({ code: 'PermissionDenied' })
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
    ).toMatchObject({ code: 'PermissionDenied' })
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 1,
          providerId: 2,
        })
      ).body,
    ).toMatchObject({ code: 'PermissionDenied' })
  })

  it('rejects provider materialize when the provider owner differs from the Computer owner', async () => {
    await fixture()
    await target.client.query('UPDATE "modelProviders" SET "ownerUserId" = 2 WHERE "id" = 1')
    expect(
      (
        await rpc('daemon/provider/materialize', {
          sessionId: 1,
          providerId: 1,
        })
      ).body,
    ).toMatchObject({ code: 'PermissionDenied' })
  })

  it('projects only capacity-active memories into execution context in stable ID order', async () => {
    await fixture()
    const insertMemory = async (
      scope: 'agent' | 'repo',
      memoryPoolId: number | null,
      repoId: number | null,
      content: string,
      at: number,
      deletedAt: number | null,
      name: string | null = null,
    ) => {
      const row = await target.one<{ id: number }>(
        `INSERT INTO "memories" ("scope","memoryPoolId","repoId","name","content","createdTaskId","createdAgentId","lastUsedTaskId","usedTaskCount","lastActivatedAt","createdAt","updatedAt","deletedAt")
         VALUES ($1,$2,$3,$4,$5,NULL,NULL,NULL,0,$6,$6,$6,$7) RETURNING "id"`,
        [scope, memoryPoolId, repoId, name, content, at, deletedAt],
      )
      if (!row) throw new Error('missing memory id')
      return row.id
    }
    const oldActiveId = await insertMemory('agent', 1, null, 'old active', 100, null)
    const overflowId = await insertMemory('agent', 1, null, 'x'.repeat(64_001), 300, null)
    const newActiveId = await insertMemory(
      'agent',
      1,
      null,
      'new active',
      200,
      null,
      '新上下文用 <name> & 属性',
    )
    const repoActiveId = await insertMemory(
      'repo',
      null,
      1,
      'repo active',
      150,
      null,
      '仓库记忆使用稳定入口',
    )
    await insertMemory('agent', 1, null, 'forgotten', 400, 500)
    await target.client.query(
      'INSERT INTO "memoryReinforces" ("memoryId","taskId","agentId","note","createdAt") VALUES ($1,1,1,$2,600)',
      [newActiveId, '用于新上下文验证'],
    )

    const context = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 1,
      agentId: 1,
    })

    expect(context.response.status).toBe(200)
    expect(context.body.memories).toEqual([
      expect.objectContaining({
        id: oldActiveId,
        scope: 'agent',
        memoryPoolId: 1,
        name: null,
        content: 'old active',
      }),
      expect.objectContaining({
        id: newActiveId,
        scope: 'agent',
        memoryPoolId: 1,
        name: '新上下文用 <name> & 属性',
        content: 'new active',
      }),
      expect.objectContaining({
        id: repoActiveId,
        scope: 'repo',
        name: '仓库记忆使用稳定入口',
        content: 'repo active',
      }),
    ])
    expect(
      (context.body.memories as Array<{ id: number }>).map((memory) => memory.id),
    ).not.toContain(overflowId)
    expect(JSON.stringify(context.body.memories)).not.toContain('forgotten')
    expect(context.body.agentMemory).toBe(`<memory_scope scope="agent">
  <memory id="${oldActiveId}">
    old active
  </memory>
  <memory id="${newActiveId}" name="新上下文用 &lt;name&gt; &amp; 属性">
    new active
    <reinforce task="1">用于新上下文验证</reinforce>
  </memory>
</memory_scope>
<memory_scope scope="repo">
  <memory id="${repoActiveId}" name="仓库记忆使用稳定入口">
    repo active
  </memory>
</memory_scope>`)
  })
  it('uploads and downloads exact session-task bytes', async () => {
    await fixture()
    const bytes = new Uint8Array([0, 255, 1, 2, 3])
    const form = new FormData()
    form.set('taskId', '1')
    form.set('file', new File([bytes], 'fixture.bin', { type: 'application/x-test' }))
    const u = await fetch(`${base}/api/attachment/upload`, {
      method: 'POST',
      headers: {
        authorization: `Computer ${computerToken}`,
        'x-beecodeai-caller-session-id': '1',
      },
      body: form,
    })
    expect(u.status).toBe(200)
    const uploaded = (await u.json()) as Record<string, unknown>
    const d = await fetch(
      `${base}/api/attachment/${String(uploaded.attachmentRef).slice('mention://attachment/'.length)}`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )
    expect(d.status).toBe(200)
    expect(d.headers.get('content-type')).toBe('application/octet-stream')
    expect(d.headers.get('content-length')).toBe(String(bytes.length))
    expect(
      createHash('sha256')
        .update(Buffer.from(await d.arrayBuffer()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(bytes).digest('hex'))
  })
  it('downloads an empty session attachment with canonical zero length', async () => {
    await fixture()
    const form = new FormData()
    form.set('taskId', '1')
    form.set('file', new File([], 'empty.bin', { type: 'application/octet-stream' }))
    const uploaded = (await (
      await fetch(`${base}/api/attachment/upload`, {
        method: 'POST',
        headers: {
          authorization: `Computer ${computerToken}`,
          'x-beecodeai-caller-session-id': '1',
        },
        body: form,
      })
    ).json()) as Record<string, unknown>
    const response = await fetch(
      `${base}/api/attachment/${String(uploaded.attachmentRef).slice('mention://attachment/'.length)}`,
      { headers: { authorization: `Computer ${computerToken}` } },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-length')).toBe('0')
    expect((await response.arrayBuffer()).byteLength).toBe(0)
  })
})

it('applies ordered Computer heartbeats without letting duplicates overwrite newer facts', async () => {
  await fixture()
  await target.client.query(
    'UPDATE "computers" SET "instanceId"=$1,"lastReportSeq"=0 WHERE "id"=1',
    ['instance-current'],
  )
  const published: unknown[] = []
  const unsubscribe = deps.globalEvents.subscribe((event) => published.push(event))

  const first = await rpc('daemon/computer/heartbeat', {
    computerId: 1,
    instanceId: 'instance-current',
    reportSeq: 1,
    sessions: [{ sessionId: 1, lastStatus: 'turn_error' }],
  })
  expect(first.response.status).toBe(200)
  expect(first.body).toEqual({ status: 'acknowledged', reportSeq: 1 })
  expect(
    await target.one(
      'SELECT "lastReportSeq","lastSeenAt" IS NOT NULL AS "seen","lastStatus" FROM "computers" JOIN "sessions" ON "sessions"."computerId"="computers"."id" WHERE "computers"."id"=1',
    ),
  ).toEqual({
    lastReportSeq: '1',
    seen: true,
    lastStatus: 'turn_error',
  })
  expect(published).toEqual([
    { type: 'session.updated', sessionId: 1, taskId: 1 },
    { type: 'computer.updated', computerId: 1 },
  ])

  const duplicate = await rpc('daemon/computer/heartbeat', {
    computerId: 1,
    instanceId: 'instance-current',
    reportSeq: 1,
    sessions: [{ sessionId: 1, lastStatus: 'idle' }],
  })
  expect(duplicate.response.status).toBe(200)
  expect(await target.one('SELECT "lastStatus" FROM "sessions" WHERE "id"=1')).toEqual({
    lastStatus: 'turn_error',
  })
  expect(published).toEqual([
    { type: 'session.updated', sessionId: 1, taskId: 1 },
    { type: 'computer.updated', computerId: 1 },
  ])

  unsubscribe()
})

it('materializes assets by ID and redacts their secrets from logs', async () => {
  await fixture()
  await target.client.query(
    `INSERT INTO "credentials" ("id","name","description","instructions","envText","repoId","createdAt","updatedAt") VALUES (4,'Foreign','','','DO_NOT_LOG',1,1,1);
     INSERT INTO "credentialRepos" ("credentialId","repoId","autoMaterialize","createdAt","updatedAt") VALUES (4,1,false,1,1)`,
  )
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

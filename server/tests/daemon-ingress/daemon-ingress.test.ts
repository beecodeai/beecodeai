import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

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
    INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'device-owner@test','Device Owner','active','x',false,1,1),(2,'repo-owner@test','Repo Owner','active','x',false,1,1);
    INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","deletedAt","createdAt","updatedAt") VALUES (1,1,'C',decode('${computerTokenHash(computerToken).toString('hex')}','hex'),NULL,1,1);
    INSERT INTO "modelProviders" ("id","ownerUserId","name","apiKey","anthropicUrl","models","order","createdAt","updatedAt") VALUES (1,1,'Provider 1','provider-canary','https://provider-1.test','[]'::jsonb,NULL,1,1),(2,1,'Provider 2','other-provider-canary','https://provider-2.test','[]'::jsonb,NULL,1,1);
    INSERT INTO "credentials" ("id","name","description","instructions","envText","teamId","autoMaterialize","createdAt","updatedAt") VALUES (1,'Cred','','','TOKEN=credential-canary',1,true,1,1),(2,'Referenced','','','TOKEN=referenced-canary',1,true,1,1),(3,'Unreferenced','','','TOKEN=unreferenced-canary',1,false,1,1);
    INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (1,'key','file-canary','utf8',11,1,1);
    INSERT INTO "agents" ("id","computerId","name","description","providerId","runtimeType","builtinModel","modelApi","order","createdAt","updatedAt") VALUES (1,1,'Agent','Desc',1,'claude','','anthropic.messages',NULL,1,1);
    INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","branch","localPath","description","subdirectory","allowInitScript","initSh","workdirCacheJson","createdAt","updatedAt") VALUES (1,'Repo 1','local_path',1,NULL,NULL,'/canonical/path','Repo',NULL,false,NULL,'{"version":1,"entries":[]}',1,1),(2,'Repo 2','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,1,1);
    INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES (1,1,1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","pausedAgentIds","executorAgentId","reviewerAgentId","lastEventId","relatedIds","createdAt","updatedAt","closedAt","isRecurring","recurrenceRule","dtstart","lastTriggeredAt","recurringAgentIds","nextRunAt","workflowStage","privilegedMode","credentialIds","referencedRepoIds","autoFollowUpEnabled","autoFollowUpLastActivityAt") VALUES (1,1,'Task','Description','open','[1]'::jsonb,'[]'::jsonb,NULL,NULL,3,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[1]'::jsonb,'[2]'::jsonb,false,NULL),(2,1,'Other','','open','[]'::jsonb,'[]'::jsonb,NULL,NULL,2,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'discussing',false,'[]'::jsonb,'[]'::jsonb,false,NULL);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","lastStatus","lastStatusAt","createdAt","updatedAt","desiredEndedAt") VALUES (1,1,1,1,'active',NULL,NULL,NULL,1,1,NULL);
    INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","authorTaskId","createdAt","content") VALUES (1,1,'comment',NULL,'user',NULL,1,'one'),(2,2,'comment',NULL,'user',NULL,2,'SECRET OTHER'),(3,1,'comment',NULL,'user',NULL,3,'two');
  `)
  // task 1 的物化主体设为 repo 2 的 owner(2)，让被引用的 repo 2 有权限被物化。
  await target.client.query('UPDATE "tasks" SET "ownerUserId" = 2 WHERE "id" = 1')
  clearRepoVisibilityCache()
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  // fixture 直插明文敏感列；转密文，否则读侧 SecretDecryptFailed。
  await encryptSeededSecrets(db.orm)
}
const DATA_RPCS: Array<[string, Record<string, unknown>]> = [
  ['daemon/session/binding/get', { sessionId: 1 }],
  ['daemon/session/taskEventsCatchUp', { sessionId: 1, afterEventId: 0, limit: 10 }],
  ['daemon/executionContext/get', { sessionId: 1 }],
  ['daemon/credential/materialize', { sessionId: 1, credentialId: 1 }],
  ['daemon/provider/materialize', { sessionId: 1, providerId: 1 }],
]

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
    expect(binding.body).toEqual({
      sessionId: 1,
      taskId: 1,
      agentId: 1,
      computerId: 1,
      createdAt: 1,
      taskLastEventId: 3,
    })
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
    // 新增：投递上下文需要的负责人/创建者与人类作者名
    expect(first.body).toHaveProperty('userIdentities')
    expect(first.body).toHaveProperty('ownerUserId')
    expect(first.body).toHaveProperty('createdByUserId')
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
    // 任务水位：daemon 用它在「本机游标超前（服务端回退）」时把游标下调，避免新事件被过滤。
    expect(second.body).toMatchObject({ watermark: 3 })
  })

  it('does not expose a deleted agent name in identity maps', async () => {
    await fixture()
    await target.client.query(
      `INSERT INTO "agents" ("id","computerId","name","description","runtimeType","builtinModel","createdAt","updatedAt","deletedAt") VALUES (99,1,'Ghost #99','', 'claude','',1,1,1)`,
    )
    await target.client.query(
      `INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","authorTaskId","createdAt","content") VALUES (7,1,'comment',1,'agent',1,7,'[Ghost](mention://agent/99)'); UPDATE "tasks" SET "lastEventId"=7 WHERE "id"=1;`,
    )
    const result = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 1,
      afterEventId: 0,
      limit: 10,
    })
    expect(result.response.status).toBe(200)
    const ids = (result.body.agentIdentities as Array<{ id: number }>).map((item) => item.id)
    expect(ids).not.toContain(99)
    expect(JSON.stringify(result.body)).not.toContain('Ghost #99')
  })

  it('returns referenced Task titles for linked tasks and cross-task authors', async () => {
    await fixture()
    await target.client.query(`
      INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","authorTaskId","createdAt","content","relatedTaskId","workflowAction","oldStage","newStage") VALUES
        (4,1,'tasks_linked',NULL,'system',NULL,4,NULL,2,NULL,NULL,NULL),
        (5,1,'child_event',NULL,'system',NULL,5,'child',2,'request-review','developing','reviewing'),
        (6,1,'comment',1,'agent',2,6,'cross-task',NULL,NULL,NULL,NULL);
      UPDATE "tasks" SET "lastEventId"=6 WHERE "id"=1;
    `)

    const result = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 1,
      afterEventId: 0,
      limit: 10,
    })

    expect(result.response.status).toBe(200)
    expect(result.body.taskIdentities).toEqual([{ id: 2, title: 'Other' }])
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
  it('exposes the device owner git identity in the execution context', async () => {
    await fixture()
    const context = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(context.response.status).toBe(200)
    // 任务 owner 是 user 2，这里必须是设备 owner(user 1)：与 Gitea 身份同一来源。
    expect(context.body).toMatchObject({
      gitUserName: 'Device Owner',
      gitUserEmail: 'device-owner@test',
    })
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
    expect(text).not.toContain('messageDeliveryScript')
    expect(text).not.toContain('message_delivery_script')
    expect(context.body.agent).toMatchObject({ providerId: 1 })
    expect(context.body.repo).toMatchObject({
      workdirCacheJson: '{"version":1,"entries":[]}',
    })
    // 被引用库不再隐式带入凭证。
    expect(context.body.referencedRepos).toEqual([expect.objectContaining({ id: 2 })])
    // 契约：referencedRepos 与返回的 task.referencedRepoIds 等长逐位。
    expect(context.body.task.referencedRepoIds).toEqual([2])
    // daemon 用 task.credentialIds 裁剪物化目录；这里只下发 catalog 中存活的 id。
    expect(context.body.task.credentialIds).toEqual([1])
    expect(context.body.referencedRepos.map((repo: { id: number }) => repo.id)).toEqual(
      context.body.task.referencedRepoIds,
    )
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
    const afterDelete = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 1,
      agentId: 1,
    })
    expect(afterDelete.body.task.credentialIds).toEqual([])
    expect(afterDelete.body.credentialCatalog).toEqual([])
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

  it('projects team description, parent/child tasks, and hides soft-deleted repos', async () => {
    await fixture()
    await target.client.query(`
      UPDATE "teams" SET "description" = 'Team description' WHERE "id" = 1;
      INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","createdAt","updatedAt")
      VALUES
        (3,2,'Parent in repo 2','open',NULL,1,1),
        (4,2,'Child in repo 2','open',1,2,2),
        (5,1,'Closed child','closed',1,3,3),
        (6,1,'Open child','open',1,4,4);
      UPDATE "tasks" SET "parentTaskId" = 3 WHERE "id" = 1;
    `)

    const context = await rpc('daemon/executionContext/get', { sessionId: 1 })

    expect(context.response.status).toBe(200)
    expect(context.body.task.teamDescription).toBe('Team description')
    expect(context.body.task.parentTitle).toBe('Parent in repo 2')
    // 直属、open：repo 2 的 4 与本库的 6；关闭的 5 不列。
    expect(context.body.task.childTasks).toEqual([
      { id: 4, title: 'Child in repo 2' },
      { id: 6, title: 'Open child' },
    ])

    // 父任务库、子任务库软删后都按不可见处理：父任务标题为 null，子任务不列。
    await target.client.query('UPDATE "repos" SET "deletedAt" = 5 WHERE "id" = 2')
    const afterDelete = await rpc('daemon/executionContext/get', { sessionId: 1 })

    expect(afterDelete.response.status).toBe(200)
    expect(afterDelete.body.task.parentTitle).toBeNull()
    expect(afterDelete.body.task.childTasks).toEqual([{ id: 6, title: 'Open child' }])
  })

  it('keeps referenced repos the task subject cannot read', async () => {
    await fixture()
    // 投递不做权限过滤：主体是 user 1（读不到 repo 2）时引用库仍原样下发（负责人 236858）。
    await target.client.query('UPDATE "tasks" SET "ownerUserId" = 1 WHERE "id" = 1')
    const context = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(context.response.status).toBe(200)
    expect(context.body.referencedRepos).toEqual([expect.objectContaining({ id: 2 })])
    expect((context.body.task as Record<string, unknown>).referencedRepoIds).toEqual([2])
  })

  it('drops a referenced repo after it is soft-deleted', async () => {
    await fixture()
    await target.client.query('UPDATE "repos" SET "deletedAt" = 2 WHERE "id" = 2')
    clearRepoVisibilityCache()
    const context = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(context.response.status).toBe(200)
    expect(context.body.referencedRepos).toEqual([])
    expect((context.body.task as Record<string, unknown>).referencedRepoIds).toEqual([])
  })

  it('keeps referenced repos regardless of owner and creator', async () => {
    await fixture()
    await target.client.query(
      'UPDATE "tasks" SET "ownerUserId" = NULL, "createdByUserId" = NULL WHERE "id" = 1',
    )
    clearRepoVisibilityCache()
    const context = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(context.response.status).toBe(200)
    expect(context.body.referencedRepos).toEqual([expect.objectContaining({ id: 2 })])
    expect(context.body.task.referencedRepoIds).toEqual([2])
  })

  it('keeps a referenced repo after the subject loses membership', async () => {
    await fixture()
    await target.client.query(
      `INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES ((SELECT "teamId" FROM "repos" WHERE "id"=2),1,1,1) ON CONFLICT DO NOTHING`,
    )
    await target.client.query('UPDATE "tasks" SET "ownerUserId" = 1 WHERE "id" = 1')
    clearRepoVisibilityCache()
    const before = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(before.body.referencedRepos).toEqual([expect.objectContaining({ id: 2 })])

    await target.client.query(
      'DELETE FROM "teamMembers" WHERE "teamId" = (SELECT "teamId" FROM "repos" WHERE "id"=2) AND "userId" = 1',
    )
    clearRepoVisibilityCache()
    const after = await rpc('daemon/executionContext/get', { sessionId: 1 })
    expect(after.body.referencedRepos).toEqual([expect.objectContaining({ id: 2 })])
    expect(after.body.task.referencedRepoIds).toEqual([2])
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

  it('projects effective memories with status and reinforces into execution context', async () => {
    await fixture()
    await target.client.query('UPDATE "tasks" SET "ownerUserId" = 1 WHERE "id" = 1')
    const insertEntry = async (
      kind: string,
      status: string,
      scope: string | null,
      userId: number | null,
      teamId: number | null,
      parentId: number | null,
      content: string,
      exposition: string,
      at: number,
    ) => {
      const row = await target.one<{ id: number }>(
        'INSERT INTO "memoryEntries" ("kind","parentId","status","scope","teamId","userId","content","background","exposition","tokenCount","sourceEventId","sourceTaskId","sourceText","sourceUserId","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$12,1,$7,1,$11,$11) RETURNING "id"',
        [
          kind,
          parentId,
          status,
          scope,
          teamId,
          userId,
          content,
          'bg',
          exposition,
          content.length,
          at,
          at,
        ],
      )
      if (!row) throw new Error('missing memory id')
      return row.id
    }
    await insertEntry(
      'quote',
      'unverified',
      'user',
      1,
      null,
      null,
      'user active & <x>',
      '因为 A',
      100,
    )
    await insertEntry('quote', 'draft', 'user', 1, null, null, 'draft content', '因为 D', 120)
    const repoQuote = await insertEntry(
      'quote',
      'verified',
      'team',
      null,
      target.defaultTeamId,
      null,
      'repo active',
      '因为 R',
      110,
    )
    await insertEntry(
      'reinforce',
      'active',
      'team',
      null,
      target.defaultTeamId,
      repoQuote,
      'repo reinforce',
      '因为 RR',
      130,
    )
    const context = await rpc('daemon/executionContext/get', {
      sessionId: 1,
      taskId: 1,
      agentId: 1,
    })
    expect(context.response.status).toBe(200)
    expect(context.body).not.toHaveProperty('memories')
    expect(context.body.agent).not.toHaveProperty('memoryPoolId')
    const agentMemory = context.body.agentMemory as string
    expect(agentMemory).toContain('scope="user"')
    expect(agentMemory).toContain('scope="team"')
    expect(agentMemory).toContain('user active & <x>')
    expect(agentMemory).not.toContain('draft content')
    expect(agentMemory).toContain('repo active')
    expect(agentMemory).toContain('repo reinforce')
    expect(agentMemory).toContain('verified')
    expect(agentMemory).toContain('unverified')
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

  it('denies the 5 daemon data RPCs when the Computer owner is disabled, keeping control channel', async () => {
    await fixture()
    await target.client.query(`UPDATE "users" SET "status"='disabled' WHERE "id"=1`)
    for (const [method, body] of DATA_RPCS) {
      const result = await rpc(method, body)
      expect(result.response.status, method).toBe(401)
      expect(result.body.code, method).toBe('AccountDisabled')
    }
    // Agent 元数据 CRUD 也必须 fail-closed（agent/get、默认 agent/list）。
    // human-or-agent 走 agentAuth，需带 caller session；owner 停用应在 handler 的 actor 解析处被拒。
    const agentRpc = async (method: string, body: unknown) => {
      const res = await fetch(`${base}/api/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Computer ${computerToken}`,
          'x-beecodeai-caller-session-id': '1',
        },
        body: JSON.stringify(body),
      })
      return { response: res, body: (await res.json()) as Record<string, unknown> }
    }
    const agentGet = await agentRpc('agent/get', { id: 1 })
    expect(agentGet.response.status).toBe(401)
    expect(agentGet.body.code).toBe('AccountDisabled')
    const agentList = await agentRpc('agent/list', {})
    expect(agentList.response.status).toBe(401)
    expect(agentList.body.code).toBe('AccountDisabled')
    await target.client.query(`UPDATE "computers" SET "instanceId"='i-current' WHERE "id"=1`)
    const heartbeat = await rpc('daemon/computer/heartbeat', {
      computerId: 1,
      instanceId: 'i-current',
      reportSeq: 1,
      sessions: [],
    })
    expect(heartbeat.response.status).toBe(200)
    const cleanup = await rpc('daemon/task/cleanupCandidates', { taskIds: [1] })
    expect(cleanup.response.status).toBe(200)
    const desktopSync = await rpc('daemon/desktop/sync', {})
    expect(desktopSync.response.status).not.toBe(401)
  })

  it('denies the 5 daemon data RPCs after the owner is removed from the repo, keeping control channel', async () => {
    await fixture()
    await target.client.query(
      `UPDATE "teams" SET "ownerUserId"=2 WHERE "id"=(SELECT "teamId" FROM "repos" WHERE "id"=1)`,
    )
    await target.client.query(
      `DELETE FROM "teamMembers" WHERE "teamId" = (SELECT "teamId" FROM "repos" WHERE "id"=1) AND "userId"=1`,
    )
    clearRepoVisibilityCache()
    for (const [method, body] of DATA_RPCS) {
      const result = await rpc(method, body)
      expect(result.response.status, method).toBe(403)
      expect(result.body.code, method).toBe('PermissionDenied')
    }
    await target.client.query(`UPDATE "computers" SET "instanceId"='i-current' WHERE "id"=1`)
    const heartbeat = await rpc('daemon/computer/heartbeat', {
      computerId: 1,
      instanceId: 'i-current',
      reportSeq: 1,
      sessions: [],
    })
    expect(heartbeat.response.status).toBe(200)
  })

  it('allows daemon data RPCs for a systemTest session with no owner/member', async () => {
    await fixture()
    await target.client.query(`
      INSERT INTO "teams" ("id","ownerUserId","name","isSystem","createdAt","updatedAt") VALUES (2,1,'systemtest',true,1,1) ON CONFLICT DO NOTHING;
      INSERT INTO "repos" ("id","name","repoType","teamId","createdAt","updatedAt") VALUES (900,'Self repo','empty',2,1,1) ON CONFLICT DO NOTHING;
      INSERT INTO "tasks" ("id","repoId","teamId","title","description","status","agentIds","pausedAgentIds","executorAgentId","reviewerAgentId","lastEventId","relatedIds","createdAt","updatedAt","closedAt","isRecurring","recurrenceRule","dtstart","lastTriggeredAt","recurringAgentIds","nextRunAt","workflowStage","privilegedMode","credentialIds","referencedRepoIds","autoFollowUpEnabled","autoFollowUpLastActivityAt") VALUES (3,900,2,'Self','','open','[1]'::jsonb,'[]'::jsonb,1,1,0,'[]'::jsonb,1,1,NULL,false,NULL,NULL,NULL,'[]'::jsonb,NULL,'developing',false,'[]'::jsonb,'[]'::jsonb,false,NULL);
      INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","lastStatus","lastStatusAt","createdAt","updatedAt","desiredEndedAt") VALUES (2,3,1,1,'active',NULL,NULL,NULL,1,1,NULL);
    `)
    const binding = await rpc('daemon/session/binding/get', { sessionId: 2 })
    expect(binding.response.status).toBe(200)
    expect(binding.body).toEqual({
      sessionId: 2,
      taskId: 3,
      agentId: 1,
      computerId: 1,
      createdAt: 1,
      taskLastEventId: 0,
    })
    const context = await rpc('daemon/executionContext/get', { sessionId: 2 })
    expect(context.response.status).toBe(200)
    const catchUp = await rpc('daemon/session/taskEventsCatchUp', {
      sessionId: 2,
      afterEventId: 0,
      limit: 10,
    })
    expect(catchUp.response.status).toBe(200)
    const provider = await rpc('daemon/provider/materialize', { sessionId: 2, providerId: 1 })
    expect(provider.response.status).toBe(200)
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
  expect(published).toMatchObject([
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
  expect(published).toMatchObject([
    { type: 'session.updated', sessionId: 1, taskId: 1 },
    { type: 'computer.updated', computerId: 1 },
  ])

  unsubscribe()
})

it('materializes assets by ID and redacts their secrets from logs', async () => {
  await fixture()
  await target.client.query(
    `INSERT INTO "credentials" ("id","name","description","instructions","envText","teamId","autoMaterialize","createdAt","updatedAt") VALUES (4,'Foreign','','','DO_NOT_LOG',1,false,1,1);
     UPDATE "tasks" SET "credentialIds"='[1,4]'::jsonb WHERE "id"=1`,
  )
  await encryptSeededSecrets(db.orm)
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

describe('daemon/session/contextReset', () => {
  // task/agent 由服务端从会话行推导，调用方不再传；观测字段（压缩次数）可选。
  const request = (overrides: Record<string, unknown> = {}) => ({
    sessionId: 1,
    compactionCount: 2,
    ...overrides,
  })

  // fixture 直插显式 id，需把序列推到当前最大值，否则 planner 的 default id 会与 id=1 冲突。
  async function syncSessionSequence(): Promise<void> {
    await target.client.query(
      `SELECT setval(pg_get_serial_sequence('sessions','id'), (SELECT COALESCE(MAX("id"), 1) FROM "sessions"))`,
    )
  }

  async function sessionRows(): Promise<
    Array<{ id: number; desiredState: string; desiredReason: string | null }>
  > {
    const result = await target.client.query(
      'SELECT "id","desiredState","desiredReason" FROM "sessions" ORDER BY "id"',
    )
    return result.rows as Array<{ id: number; desiredState: string; desiredReason: string | null }>
  }

  it('S active → reset：旧 S ended/abandon，强制新建 N（不复用）', async () => {
    await fixture()
    await syncSessionSequence()
    const res = await rpc('daemon/session/contextReset', request())
    expect(res.response.status).toBe(200)
    expect(res.body.status).toBe('reset')
    expect(res.body.oldSessionId).toBe(1)
    const newId = res.body.newSessionId as number
    expect(newId).not.toBe(1)

    const rows = await sessionRows()
    expect(rows.find((r) => r.id === 1)).toMatchObject({
      desiredState: 'ended',
      desiredReason: 'abandon',
    })
    expect(rows.filter((r) => r.desiredState === 'active').map((r) => r.id)).toEqual([newId])
  })

  it('S 已 ended 且有 active N → already_ended（幂等，不重复建）', async () => {
    await fixture()
    await syncSessionSequence()
    const first = await rpc('daemon/session/contextReset', request())
    const second = await rpc('daemon/session/contextReset', request())
    expect(second.body.status).toBe('already_ended')
    expect(second.body.newSessionId).toBe(first.body.newSessionId)
    const rows = await sessionRows()
    expect(rows.filter((r) => r.desiredState === 'active')).toHaveLength(1)
  })

  it('task 已关 → not_applicable：不碰 S、不建 N', async () => {
    await fixture()
    await syncSessionSequence()
    await target.client.query(`UPDATE "tasks" SET "status" = 'closed' WHERE "id" = 1`)
    const res = await rpc('daemon/session/contextReset', request())
    expect(res.body.status).toBe('not_applicable')
    const rows = await sessionRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 1, desiredState: 'active' })
  })

  it('S 已 ended 且无 active N（他人结束）→ not_applicable：不建 N', async () => {
    await fixture()
    await syncSessionSequence()
    await target.client.query(
      `UPDATE "sessions" SET "desiredState" = 'ended', "desiredReason" = 'close' WHERE "id" = 1`,
    )
    const res = await rpc('daemon/session/contextReset', request())
    expect(res.body.status).toBe('not_applicable')
    const rows = await sessionRows()
    expect(rows).toHaveLength(1)
  })

  it('观测字段全部省略也能重置', async () => {
    await fixture()
    await syncSessionSequence()
    const res = await rpc('daemon/session/contextReset', { sessionId: 1 })
    expect(res.response.status).toBe(200)
    expect(res.body.status).toBe('reset')
  })

  it('调用方多传 taskId/agentId 不参与判定：一律以会话行为准', async () => {
    await fixture()
    await syncSessionSequence()
    const res = await rpc('daemon/session/contextReset', {
      sessionId: 1,
      taskId: 999,
      agentId: 999,
    })
    expect(res.response.status).toBe(200)
    expect(res.body.status).toBe('reset')
  })
})

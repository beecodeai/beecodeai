import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const CREDENTIAL_CANARY = 'credential-canary'
const FILE_CANARY = 'file-canary'
const API_CANARY = 'provider-canary'
const TASK_FILE_CANARY = 'task-file-canary'

interface AuditRow {
  id: number
  actorType: string
  actorUserId: number | null
  actorAgentId: number | null
  actorTaskId: number | null
  actorName: string | null
  action: string
  targetType: string
  targetId: string | null
  targetName: string | null
  outcome: string
  errorCode: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

describe.sequential('audit daemon materialize', () => {
  let root = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let server: Server
  let base = ''

  async function rpc(
    method: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, any> }> {
    const response = await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Computer ${computerToken}` },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  async function auditRows(action: string): Promise<AuditRow[]> {
    return target.query<AuditRow>('SELECT * FROM "auditEvents" WHERE action = $1 ORDER BY id', [
      action,
    ])
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-materialize-'))
    target = await openTestDatabase('beecodeai_audit_mat')
    deps = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'http://center.test',
      attachmentDir: join(root, 'attachments'),
    })
    server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw 0
    base = `http://127.0.0.1:${address.port}`

    await target.query(
      'INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,$$device-owner@test$$,$$Device Owner$$,$$active$$,$$x$$,false,1,1),(2,$$repo-owner@test$$,$$Repo Owner$$,$$active$$,$$x$$,false,1,1)',
    )
    await target.query(
      'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","deletedAt","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,NULL,1,1)',
      [computerTokenHash(computerToken)],
    )
    setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
    await target.query(
      'INSERT INTO "modelProviders" ("id","ownerUserId","name","apiKey","anthropicUrl","models","order","createdAt","updatedAt") VALUES (1,1,$$Provider 1$$,$$provider-canary$$,$$https://provider-1.test$$,$$[]$$::jsonb,NULL,1,1)',
    )
    await target.query(
      'INSERT INTO "credentials" ("id","name","description","instructions","envText","teamId","autoMaterialize","createdAt","updatedAt") VALUES (1,$$Cred$$,$$$$,$$$$,$$TOKEN=credential-canary$$,1,true,1,1),(3,$$Unshared$$,$$$$,$$$$,$$TOKEN=unshared-canary$$,1,false,1,1)',
    )
    await target.query(
      'INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (1,$$key$$,$$file-canary$$,$$utf8$$,11,1,1)',
    )
    // 任务作用域凭证：10 属于任务 1（session 1），11 属于任务 2（跨任务）。
    await target.query(
      'INSERT INTO "credentials" ("id","name","description","instructions","envText","taskId","createdAt","updatedAt") VALUES (10,$$TaskCred$$,$$$$,$$$$,$$$$,1,1,1),(11,$$OtherTaskCred$$,$$$$,$$$$,$$$$,2,1,1)',
    )
    await target.query(
      'INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (10,$$secret.pem$$,$$task-file-canary$$,$$utf8$$,16,1,1),(11,$$other.pem$$,$$other-canary$$,$$utf8$$,12,1,1)',
    )
    await target.query(
      'INSERT INTO "agents" ("id","computerId","name","description","providerId","runtimeType","builtinModel","modelApi","order","createdAt","updatedAt") VALUES (1,1,$$Agent$$,$$Desc$$,1,$$claude$$,$$$$,$$anthropic.messages$$,NULL,1,1)',
    )
    await target.query(
      'INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","branch","localPath","description","subdirectory","allowInitScript","initSh","workdirCacheJson","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$local_path$$,1,NULL,NULL,$$/canonical/path$$,$$Repo$$,NULL,false,NULL,$$ {"version":1,"entries":[]} $$::jsonb,1,1),(2,$$Repo 2$$,$$git$$,NULL,$$git:x$$,NULL,NULL,NULL,NULL,false,NULL,NULL,1,1)',
    )
    await target.query(
      'INSERT INTO "teamMembers" ("teamId","userId","createdAt","updatedAt") VALUES ((SELECT "teamId" FROM "repos" WHERE "id"=1),1,1,1)',
    )
    await target.query(
      'INSERT INTO "tasks" ("id","repoId","title","description","status","agentIds","pausedAgentIds","executorAgentId","reviewerAgentId","lastEventId","relatedIds","createdAt","updatedAt","closedAt","isRecurring","recurrenceRule","dtstart","lastTriggeredAt","recurringAgentIds","nextRunAt","workflowStage","privilegedMode","credentialIds","referencedRepoIds","autoFollowUpEnabled","autoFollowUpLastActivityAt") VALUES (1,1,$$Task$$,$$Description$$,$$open$$,$$[1]$$::jsonb,$$[]$$::jsonb,NULL,NULL,3,$$[]$$::jsonb,1,1,NULL,false,NULL,NULL,NULL,$$[]$$::jsonb,NULL,$$discussing$$,false,$$[1,10]$$::jsonb,$$[2]$$::jsonb,false,NULL)',
    )
    await target.query(
      'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","desiredReason","lastStatus","lastStatusAt","createdAt","updatedAt","desiredEndedAt") VALUES (1,1,1,1,$$active$$,NULL,NULL,NULL,1,1,NULL)',
    )
    await encryptSeededSecrets(target.database.orm)
  }, 120000)

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  }, 120000)

  beforeEach(async () => {
    await target.query('DELETE FROM "auditEvents"')
    await target.query(
      'UPDATE "tasks" SET "ownerUserId"=NULL,"executorAgentId"=NULL,"agentIds"=$$[1]$$::jsonb,"privilegedMode"=false WHERE "id"=1',
    )
    // 失败用例会把 provider owner 改成 2；复位，保证后续成功路径用例真实命中。
    await target.query('UPDATE "modelProviders" SET "ownerUserId" = 1 WHERE "id" = 1')
  })

  it('records cross-person repo credential materialize with an agent actor and no secret', async () => {
    const res = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 1 })
    expect(res.status).toBe(200)
    expect(res.body.envText).toBe(`TOKEN=${CREDENTIAL_CANARY}`)
    const rows = await auditRows('daemon/credential/materialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'agent',
      actorAgentId: 1,
      actorUserId: 1,
      actorTaskId: 1,
      actorName: 'Agent',
      targetType: 'credential',
      targetId: '1',
      targetName: 'Cred',
      outcome: 'success',
    })
    expect(rows[0]?.after).toEqual({ sessionId: 1, taskId: 1, agentId: 1, computerId: 1 })
    expect(JSON.stringify(rows[0])).not.toContain(CREDENTIAL_CANARY)
    expect(JSON.stringify(rows[0])).not.toContain(FILE_CANARY)
  })

  it('materializes a task credential only for its own task', async () => {
    const ok = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 10 })
    expect(ok.status).toBe(200)
    expect(ok.body.envText).toBe('')
    expect(ok.body.files).toEqual([
      { name: 'secret.pem', content: TASK_FILE_CANARY, contentEncoding: 'utf8', sizeBytes: 16 },
    ])

    const cross = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 11 })
    expect(cross.body.code).toBe('PermissionDenied')
  })

  it('lets a privileged executor use an undeclared team credential (task 44960)', async () => {
    await target.query(
      `INSERT INTO "teams" ("id","ownerUserId","name","agentIds","createdAt","updatedAt") VALUES (100,1,'cred-team','[1]'::jsonb,1,1) ON CONFLICT DO NOTHING`,
    )
    await target.query(
      `INSERT INTO "credentials" ("id","name","description","instructions","envText","teamId","autoMaterialize","createdAt","updatedAt") VALUES (20,'PrivCred','','','TOKEN=privileged-canary',100,false,1,1)`,
    )
    await encryptSeededSecrets(target.database.orm)
    clearRepoVisibilityCache(1)

    // 未开特权：凭证不在 tasks.credentialIds → 403
    const denied = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 20 })
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    // 开特权：actor = 任务负责人（user 1，团队 100 owner），未声明也可读
    await target.query(
      `UPDATE "tasks" SET "ownerUserId"=1,"executorAgentId"=1,"agentIds"='[1]'::jsonb,"privilegedMode"=true WHERE "id"=1`,
    )
    const ok = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 20 })
    expect(ok.status).toBe(200)
    expect(ok.body.envText).toBe('TOKEN=privileged-canary')
    expect(ok.body.envKeys).toEqual(['TOKEN'])

    // 关掉特权：回到 declared-only
    await target.query('UPDATE "tasks" SET "privilegedMode"=false WHERE "id"=1')
    const again = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 20 })
    expect(again.status).toBe(403)

    // 复位任务行，避免影响后续用例
    await target.query(
      `UPDATE "tasks" SET "ownerUserId"=NULL,"executorAgentId"=NULL,"agentIds"='[1]'::jsonb,"privilegedMode"=false WHERE "id"=1`,
    )
  })

  it('records a failure row when the credential is not shared to the task repo', async () => {
    const res = await rpc('daemon/credential/materialize', { sessionId: 1, credentialId: 3 })
    expect(res.body.code).toBe('PermissionDenied')
    const rows = await auditRows('daemon/credential/materialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      actorAgentId: 1,
      targetId: '3',
      errorCode: 'PermissionDenied',
    })
  })

  it('falls back to anonymous when the session cannot be resolved', async () => {
    const res = await rpc('daemon/credential/materialize', { sessionId: 999999, credentialId: 1 })
    expect(res.body.code).toBe('SessionNotFound')
    const rows = await auditRows('daemon/credential/materialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      actorType: 'anonymous',
      actorAgentId: null,
    })
    expect(rows[0]?.targetId).toBe('1')
  })

  it('dedupes provider materialize success per agent and provider', async () => {
    const first = await rpc('daemon/provider/materialize', { sessionId: 1, providerId: 1 })
    expect(first.status).toBe(200)
    expect(first.body.apiKey).toBe(API_CANARY)
    const second = await rpc('daemon/provider/materialize', { sessionId: 1, providerId: 1 })
    expect(second.status).toBe(200)
    expect(second.body.apiKey).toBe(API_CANARY)
    const rows = await auditRows('daemon/provider/materialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'agent',
      actorAgentId: 1,
      targetType: 'modelProvider',
      targetId: '1',
      outcome: 'success',
    })
    expect(rows[0]?.after).toMatchObject({
      sessionId: 1,
      agentId: 1,
      computerId: 1,
      modelApi: 'anthropic.messages',
    })
    expect(JSON.stringify(rows[0])).not.toContain(API_CANARY)
  })

  it('records every provider materialize failure', async () => {
    await target.query('UPDATE "modelProviders" SET "ownerUserId" = 2 WHERE "id" = 1')
    const res = await rpc('daemon/provider/materialize', { sessionId: 1, providerId: 1 })
    expect(res.body.code).toBe('PermissionDenied')
    const rows = await auditRows('daemon/provider/materialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      actorAgentId: 1,
      targetId: '1',
      errorCode: 'PermissionDenied',
    })
    expect(JSON.stringify(rows[0])).not.toContain(API_CANARY)
  })

  it('never writes any canary plaintext to auditEvents', async () => {
    await target.query('DELETE FROM "auditEvents"')
    const credential = await rpc('daemon/credential/materialize', {
      sessionId: 1,
      credentialId: 1,
    })
    expect(credential.status).toBe(200)
    const provider = await rpc('daemon/provider/materialize', { sessionId: 1, providerId: 1 })
    expect(provider.status).toBe(200)
    const rows = await target.query<AuditRow>('SELECT * FROM "auditEvents"')
    const text = JSON.stringify(rows)
    expect(text).not.toContain(CREDENTIAL_CANARY)
    expect(text).not.toContain(FILE_CANARY)
    expect(text).not.toContain(API_CANARY)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { requireAuditActor } from '../../src/audit.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { createRouter } from '../../src/router-setup.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'TESTCODE'
const PASSWORD = 'password'
const ENV_CANARY = 'TOKEN=credential-canary-1'
const FILE_CANARY = 'file-canary-1'
const API_CANARY = 'provider-canary-1'

interface AuditRow {
  id: number
  actorType: string
  actorUserId: number | null
  actorAgentId: number | null
  actorName: string | null
  action: string
  targetType: string
  targetId: string | null
  targetName: string | null
  outcome: string
  errorCode: string | null
  errorMessage: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  sourceIp: string | null
  requestId: string | null
}

describe.sequential('audit credential & provider', () => {
  let root = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp>
  let token = ''
  let ownerId = 0

  async function post(
    method: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, any> }> {
    const response = await app.request(`/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  async function auditRows(action: string): Promise<AuditRow[]> {
    return target.query<AuditRow>('SELECT * FROM "auditEvents" WHERE action = $1 ORDER BY id', [
      action,
    ])
  }

  async function createCredential(body: Record<string, unknown>): Promise<number> {
    const res = await post('credential/create', body)
    expect(res.status).toBe(200)
    return Number(res.body.id)
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-credential-'))
    target = await openTestDatabase('beecodeai_audit_cred')
    const previous = process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
    process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = BOOTSTRAP_CODE
    try {
      deps = createServerDependencies(target.database, {
        daemonTransport: createTestDaemonTransport(target.database),
        publicUrl: 'http://center.test',
        attachmentDir: join(root, 'attachments'),
      })
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE
      else process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE = previous
    }
    await deps.humanAuth.initializeBootstrap()
    app = buildApp({ deps, router: createRouter() })
    const bootstrap = await app.request('/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        bootstrapCode: BOOTSTRAP_CODE,
        email: 'owner@example.test',
        displayName: 'Owner',
        password: PASSWORD,
      }),
    })
    const bootBody = (await bootstrap.json()) as Record<string, any>
    token = String(bootBody.token)
    ownerId = Number((bootBody.user as { id: number }).id)
    await target.query(
      'INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","branch","localPath","description","subdirectory","allowInitScript","initSh","workdirCacheJson","ownerUserId","createdAt","updatedAt") VALUES (1,\'Repo 1\',\'git\',NULL,\'git:x\',NULL,NULL,NULL,NULL,false,NULL,NULL,$1,1,1),(2,\'Repo 2\',\'git\',NULL,\'git:y\',NULL,NULL,NULL,NULL,false,NULL,NULL,$1,1,1)',
      [ownerId],
    )
  }, 120000)

  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  }, 120000)

  beforeEach(async () => {
    await target.query('DELETE FROM "auditEvents"')
    await target.query('DELETE FROM "credentialFiles"')
    await target.query('DELETE FROM "credentialRepos"')
    await target.query('DELETE FROM "credentials"')
    await target.query('DELETE FROM "modelProviders"')
  })

  it('credential/create records ownership fields and no env text', async () => {
    const id = await createCredential({
      name: 'Cred A',
      envText: ENV_CANARY,
      instructions: 'use it',
    })
    const rows = await auditRows('credential/create')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'human',
      actorUserId: ownerId,
      actorName: 'Owner',
      targetType: 'credential',
      targetId: String(id),
      targetName: 'Cred A',
      outcome: 'success',
    })
    expect(rows[0]?.after).toEqual({ name: 'Cred A', ownerUserId: ownerId, repoId: null })
    expect(JSON.stringify(rows[0])).not.toContain(ENV_CANARY)
  })

  it('credential/create records repoId for a repo-owned credential', async () => {
    const id = await createCredential({ name: 'Repo Cred', repoId: 1, envText: ENV_CANARY })
    const [row] = await auditRows('credential/create')
    expect(row?.after).toEqual({ name: 'Repo Cred', ownerUserId: null, repoId: 1 })
    expect(row?.targetId).toBe(String(id))
  })

  it('credential/update records envTextChanged and instructions value, never the plaintext', async () => {
    const id = await createCredential({
      name: 'C',
      envText: 'TOKEN=old',
      instructions: 'old instr',
    })
    const res = await post('credential/update', {
      id,
      envText: 'TOKEN=new-secret',
      instructions: 'new instr',
    })
    expect(res.status).toBe(200)
    const [row] = await auditRows('credential/update')
    expect(row?.after).toMatchObject({ envTextChanged: true, instructions: 'new instr' })
    expect(row?.before).toMatchObject({ instructions: 'old instr' })
    expect(JSON.stringify(row)).not.toContain('TOKEN=new-secret')
  })

  it('credential/update treats an unchanged envText as a no-op (SecretBox.contentChanged)', async () => {
    const id = await createCredential({ name: 'C', envText: 'TOKEN=same' })
    const res = await post('credential/update', { id, envText: 'TOKEN=same' })
    expect(res.status).toBe(200)
    expect(await auditRows('credential/update')).toHaveLength(0)
  })

  it('credential/update truncates instructions in before and after', async () => {
    const long = 'y'.repeat(1500)
    const id = await createCredential({ name: 'C', instructions: long })
    const res = await post('credential/update', { id, instructions: `${long}x` })
    expect(res.status).toBe(200)
    const [row] = await auditRows('credential/update')
    expect(String(row?.before?.instructions).length).toBe(1000)
    expect(String(row?.after?.instructions).length).toBe(1000)
  })

  it('credential/update records filesChanged without file content', async () => {
    const id = await createCredential({ name: 'C' })
    const res = await post('credential/update', {
      id,
      files: [{ name: 'key.txt', content: FILE_CANARY, contentEncoding: 'utf8' }],
    })
    expect(res.status).toBe(200)
    const [row] = await auditRows('credential/update')
    expect(row?.after).toMatchObject({ filesChanged: true })
    expect(JSON.stringify(row)).not.toContain(FILE_CANARY)
  })

  it('credential/save records owner and shared-set changes', async () => {
    const id = await createCredential({ name: 'C', repoId: 1 })
    const res = await post('credential/save', { id, ownerRepoId: 2 })
    expect(res.status).toBe(200)
    const [row] = await auditRows('credential/save')
    expect(row?.before).toMatchObject({ ownerRepoId: 1, accessRepoIds: [] })
    expect(row?.after).toMatchObject({ ownerRepoId: 2, accessRepoIds: [1] })
  })

  it('credential/save writes no success row when nothing changes', async () => {
    const id = await createCredential({ name: 'C', repoId: 1 })
    const res = await post('credential/save', { id, ownerRepoId: 1 })
    expect(res.status).toBe(200)
    expect(await auditRows('credential/save')).toHaveLength(0)
  })

  it('credential/delete records the pre-delete ownership snapshot', async () => {
    const id = await createCredential({ name: 'C', repoId: 1 })
    const res = await post('credential/delete', { id })
    expect(res.status).toBe(200)
    const [row] = await auditRows('credential/delete')
    expect(row?.before).toEqual({ name: 'C', ownerUserId: null, repoId: 1 })
    expect(row?.after).toBeNull()
  })

  it('credential/reveal records exactly one row without plaintext', async () => {
    const id = await createCredential({
      name: 'C',
      envText: ENV_CANARY,
      files: [{ name: 'key.txt', content: FILE_CANARY, contentEncoding: 'utf8' }],
    })
    const res = await post('credential/reveal', { id })
    expect(res.status).toBe(200)
    expect(res.body.envText).toBe(ENV_CANARY)
    const rows = await auditRows('credential/reveal')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.after).toEqual({})
    expect(JSON.stringify(rows[0])).not.toContain(ENV_CANARY)
    expect(JSON.stringify(rows[0])).not.toContain(FILE_CANARY)
  })

  it('modelProvider/create records modelIds and metadata without apiKey', async () => {
    const res = await post('modelProvider/create', {
      name: 'P1',
      apiKey: API_CANARY,
      openaiUrl: 'https://p1.test/v1',
      models: [{ id: 'm1' }, { id: 'm2' }],
      isSupportResponsesApi: true,
      order: 3,
    })
    expect(res.status).toBe(200)
    const [row] = await auditRows('modelProvider/create')
    expect(row?.after).toMatchObject({
      name: 'P1',
      ownerUserId: ownerId,
      modelIds: ['m1', 'm2'],
      openaiUrl: 'https://p1.test/v1',
      isSupportResponsesApi: true,
      order: 3,
    })
    expect(JSON.stringify(row)).not.toContain(API_CANARY)
  })

  it('modelProvider/update preserves types and flags apiKey change', async () => {
    const create = await post('modelProvider/create', {
      name: 'P2',
      apiKey: 'first-key',
      anthropicUrl: 'https://a.test',
      openaiUrl: 'https://o.test/v1',
      models: [{ id: 'm' }],
      order: 1,
    })
    const id = Number(create.body.id)
    const res = await post('modelProvider/update', {
      id,
      name: 'P2b',
      apiKey: `${API_CANARY}-2`,
      order: 7,
    })
    expect(res.status).toBe(200)
    const [row] = await auditRows('modelProvider/update')
    expect(row?.after).toMatchObject({ name: 'P2b', apiKeyChanged: true, order: 7 })
    expect(row?.before).toMatchObject({ name: 'P2', order: 1 })
    expect(typeof row?.after?.order).toBe('number')
    expect(JSON.stringify(row)).not.toContain(API_CANARY)

    // 清空 order：null 必须原样记 null，而不是字符串 "null"。
    await target.query('DELETE FROM "auditEvents"')
    const cleared = await post('modelProvider/update', { id, order: null })
    expect(cleared.status).toBe(200)
    const [clearRow] = await auditRows('modelProvider/update')
    expect(clearRow?.after?.order).toBeNull()
    expect(clearRow?.before).toMatchObject({ order: 7 })
  })

  it('modelProvider/update writes no success row when nothing changes', async () => {
    const create = await post('modelProvider/create', {
      name: 'P5',
      apiKey: 'k',
      openaiUrl: 'https://p5.test/v1',
      models: [{ id: 'm' }],
    })
    const id = Number(create.body.id)
    const res = await post('modelProvider/update', { id, name: 'P5' })
    expect(res.status).toBe(200)
    expect(await auditRows('modelProvider/update')).toHaveLength(0)
  })

  it('modelProvider/delete records the pre-delete snapshot', async () => {
    const create = await post('modelProvider/create', {
      name: 'P3',
      apiKey: 'k',
      openaiUrl: 'https://p3.test/v1',
      models: [{ id: 'm' }],
    })
    const id = Number(create.body.id)
    const res = await post('modelProvider/delete', { id })
    expect(res.status).toBe(200)
    const [row] = await auditRows('modelProvider/delete')
    expect(row?.before).toEqual({ name: 'P3', ownerUserId: ownerId })
  })

  it('modelProvider/reveal records exactly one row without apiKey', async () => {
    const create = await post('modelProvider/create', {
      name: 'P4',
      apiKey: API_CANARY,
      openaiUrl: 'https://p4.test/v1',
      models: [{ id: 'm' }],
    })
    const id = Number(create.body.id)
    const res = await post('modelProvider/reveal', { id })
    expect(res.status).toBe(200)
    const rows = await auditRows('modelProvider/reveal')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.after).toEqual({})
    expect(JSON.stringify(rows[0])).not.toContain(API_CANARY)
  })

  it('records a failure row for a missing credential', async () => {
    const res = await post('credential/delete', { id: 999999 })
    expect(res.body.code).toBe('ObjectNotFound')
    const rows = await auditRows('credential/delete')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      errorCode: 'ObjectNotFound',
      targetId: '999999',
      actorType: 'human',
    })
    expect(rows[0]?.after).toBeNull()
  })

  it('never writes any canary plaintext to auditEvents', async () => {
    await target.query('DELETE FROM "auditEvents"')
    const id = await createCredential({
      name: 'Canary',
      envText: ENV_CANARY,
      files: [{ name: 'k', content: FILE_CANARY, contentEncoding: 'utf8' }],
    })
    await post('credential/reveal', { id })
    const create = await post('modelProvider/create', {
      name: 'PCanary',
      apiKey: API_CANARY,
      openaiUrl: 'https://can.test/v1',
      models: [{ id: 'm' }],
    })
    await post('modelProvider/reveal', { id: Number(create.body.id) })
    const rows = await target.query<AuditRow>('SELECT * FROM "auditEvents"')
    const text = JSON.stringify(rows)
    expect(text).not.toContain(ENV_CANARY)
    expect(text).not.toContain(FILE_CANARY)
    expect(text).not.toContain(API_CANARY)
  })

  it('requireAuditActor keeps a resolvable actor and fails closed otherwise', async () => {
    const base = { deps: { db: target.database }, requestId: 'actor' } as unknown as HandlerCtx
    await expect(
      requireAuditActor({
        ...base,
        humanPrincipal: {
          audience: 'human',
          userId: ownerId,
          authSessionId: 1,
          isSuperAdmin: true,
        },
      }),
    ).resolves.toEqual({ type: 'human', userId: ownerId, name: 'Owner' })
    await expect(
      requireAuditActor({
        ...base,
        agentPrincipal: {
          audience: 'computer',
          computerId: 1,
          sessionId: 1,
          taskId: 1,
          agentId: 999999,
        },
      }),
    ).rejects.toMatchObject({ code: 'InternalError' })
  })
})

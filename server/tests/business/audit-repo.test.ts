import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { AUDITED_METHODS } from '../../src/audit.js'
import { agents, computers, credentialRepos, credentials, users } from '../../src/db/schema.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { clearRepoVisibilityCache } from '../../src/repo-visibility.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const S4_METHODS = [
  'repo/create',
  'repo/update',
  'repo/delete',
  'repo/removeCredentialShare',
  'repo/setCredentialAutoMaterialize',
] as const

const TEAM_AUDITED_METHODS = [
  'team/create',
  'team/update',
  'team/delete',
  'team/addMember',
  'team/removeMember',
  'team/addAgent',
  'team/removeAgent',
] as const

interface AuditRow {
  actorType: string
  actorUserId: number | null
  action: string
  targetType: string
  targetId: string | null
  outcome: string
  errorCode: string | null
  before: unknown
  after: Record<string, unknown> | null
}

describe.sequential('audit repo governance end-to-end', () => {
  let root = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp>
  let token = ''
  let secondUserId = 0
  let agentId = 0
  let nameSeq = 0

  async function rpc(method: string, params: unknown = {}, options: { requestId?: string } = {}) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...humanHeaders(token),
    }
    if (options.requestId !== undefined) headers['x-request-id'] = options.requestId
    const response = await app.request(`/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  function auditRows(action: string, outcome: 'success' | 'failure') {
    return target.query<AuditRow>(
      'SELECT * FROM "auditEvents" WHERE action = $1 AND outcome = $2 ORDER BY id',
      [action, outcome],
    )
  }

  const successRows = (action: string) => auditRows(action, 'success')
  const failureRows = (action: string) => auditRows(action, 'failure')

  async function createRepo(prefix: string, extra: Record<string, unknown> = {}): Promise<number> {
    nameSeq += 1
    const name = `${prefix}-${nameSeq}`
    const response = await rpc('repo/create', {
      teamId: 1,
      name,
      repoType: 'git',
      gitUrl: `git@example/${name}.git`,
      ...extra,
    })
    expect(response.status).toBe(200)
    return response.body.id as number
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-repo-'))
    target = await openTestDatabase('beecodeai_audit_repo')
    token = await seedHumanSession(target.database, 'audit-repo')
    const [computer] = await target.database.orm
      .insert(computers)
      .values({ ownerUserId: 1, name: 'Audit Computer', createdAt: 1, updatedAt: 1 })
      .returning({ id: computers.id })
    const [agent] = await target.database.orm
      .insert(agents)
      .values({
        computerId: computer?.id ?? 0,
        name: 'Audit Agent',
        description: '',
        runtimeType: 'claude',
        builtinModel: '',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: agents.id })
    agentId = agent?.id ?? 0
    const [second] = await target.database.orm
      .insert(users)
      .values({
        email: 'audit-second@example.test',
        displayName: 'Second',
        status: 'active',
        passwordHash: 'x',
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: users.id })
    secondUserId = second?.id ?? 0
    deps = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'https://center.example.test',
      attachmentDir: join(root, 'attachments'),
    })
    app = buildApp({ deps, router: createRouter() })
  })

  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  })

  beforeEach(async () => {
    await target.query('DELETE FROM "auditEvents"')
    clearRepoVisibilityCache()
  })

  it('registers the remaining repo methods and team governance as audited', () => {
    for (const method of S4_METHODS) {
      expect(AUDITED_METHODS.get(method)?.targetType, method).toBe('repo')
      expect(AUDITED_METHODS.get(method)?.failureAudited, method).toBe(true)
    }
    for (const method of ['repo/removeCredentialShare', 'repo/setCredentialAutoMaterialize'])
      expect(AUDITED_METHODS.get(method)?.targetIdParam, method).toBe('repoId')
    for (const method of TEAM_AUDITED_METHODS) {
      expect(AUDITED_METHODS.get(method)?.targetType, method).toBe('team')
      expect(AUDITED_METHODS.get(method)?.failureAudited, method).toBe(true)
    }
    for (const method of [
      'team/addMember',
      'team/removeMember',
      'team/addAgent',
      'team/removeAgent',
    ])
      expect(AUDITED_METHODS.get(method)?.targetIdParam, method).toBe('teamId')
  })

  it('audits repo/create with after name/repoType/teamId', async () => {
    const repoId = await createRepo('create-case')
    const rows = await successRows('repo/create')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: 1,
      targetType: 'repo',
      targetId: String(repoId),
      outcome: 'success',
    })
    expect(rows[0]?.after).toMatchObject({
      name: expect.stringContaining('create-case-'),
      repoType: 'git',
      teamId: 1,
    })
  })

  it('audits repo/update gitUrl with before/after values', async () => {
    const repoId = await createRepo('update-git')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/update', { id: repoId, gitUrl: 'git@example/updated.git' })
    expect(response.status).toBe(200)
    const rows = await successRows('repo/update')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ gitUrl: expect.stringContaining('update-git-') })
    expect(rows[0]?.after).toEqual({ gitUrl: 'git@example/updated.git' })
  })

  it('records initSh/workdirCache changes as booleans without values', async () => {
    const repoId = await createRepo('update-script')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/update', {
      id: repoId,
      initSh: 'INIT_SENTINEL_43759',
      workdirCacheJson: '{"sentinel":"CACHE_SENTINEL_43759"}',
    })
    expect(response.status).toBe(200)
    const rows = await successRows('repo/update')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.after).toEqual({ initShChanged: true, workdirCacheChanged: true })
    const leaked = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      ['%SENTINEL_43759%'],
    )
    expect(leaked[0]?.count).toBe(0)
  })

  it('does not audit a no-op repo/update', async () => {
    const repoId = await createRepo('update-noop')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/update', { id: repoId })
    expect(response.status).toBe(200)
    expect(await successRows('repo/update')).toHaveLength(0)
  })

  it('audits repo/delete before name/ownerUserId', async () => {
    const repoId = await createRepo('delete-case')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/delete', { id: repoId })
    expect(response.status).toBe(200)
    const rows = await successRows('repo/delete')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toMatchObject({
      name: expect.stringContaining('delete-case-'),
      teamId: expect.any(Number),
    })
  })

  it('audits team member add and remove', async () => {
    const team = await rpc('team/create', { name: 'audit-member-team' })
    const teamId = Number(team.body.id)
    await target.query('DELETE FROM "auditEvents"')
    const add = await rpc('team/addMember', { teamId, userId: secondUserId, role: 'maintainer' })
    expect(add.status).toBe(200)
    let rows = await successRows('team/addMember')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.after).toEqual({ userId: secondUserId, role: 'maintainer' })

    const remove = await rpc('team/removeMember', { teamId, userId: secondUserId })
    expect(remove.status).toBe(200)
    rows = await successRows('team/removeMember')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ userId: secondUserId, role: 'maintainer' })

    const again = await rpc('team/removeMember', { teamId, userId: secondUserId })
    expect(again.status).toBe(200)
    expect(await successRows('team/removeMember')).toHaveLength(1)
  })
  it('audits team addAgent/removeAgent only when membership really changes', async () => {
    const repo = await rpc('repo/create', { teamId: 1, name: 'agent-case', repoType: 'empty' })
    const teamId = Number(repo.body.teamId)
    await target.query('DELETE FROM "auditEvents"')
    const first = await rpc('team/addAgent', { teamId, agentId })
    expect(first.status).toBe(200)
    expect(first.body.added).toBe(true)
    let rows = await successRows('team/addAgent')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.after).toEqual({ agentId })

    const second = await rpc('team/addAgent', { teamId, agentId })
    expect(second.status).toBe(200)
    expect(second.body.added).toBe(false)
    expect(await successRows('team/addAgent')).toHaveLength(1)

    const remove = await rpc('team/removeAgent', { teamId, agentId })
    expect(remove.status).toBe(200)
    expect(remove.body.removed).toBe(true)
    rows = await successRows('team/removeAgent')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ agentId })

    const again = await rpc('team/removeAgent', { teamId, agentId })
    expect(again.status).toBe(200)
    expect(again.body.removed).toBe(false)
    expect(await successRows('team/removeAgent')).toHaveLength(1)
  })

  it('audits credential share removal and autoMaterialize changes', async () => {
    const ownerRepoId = await createRepo('cred-owner')
    const shareRepoId = await createRepo('cred-share')
    const [credential] = await target.database.orm
      .insert(credentials)
      .values({ name: 'shared-cred', repoId: ownerRepoId, createdAt: 1, updatedAt: 1 })
      .returning({ id: credentials.id })
    const credentialId = credential?.id ?? 0
    await target.database.orm.insert(credentialRepos).values({
      credentialId,
      repoId: shareRepoId,
      autoMaterialize: false,
      createdAt: 1,
      updatedAt: 1,
    })
    await target.query('DELETE FROM "auditEvents"')

    const enabled = await rpc('repo/setCredentialAutoMaterialize', {
      repoId: shareRepoId,
      credentialId,
      enabled: true,
    })
    expect(enabled.status).toBe(200)
    let rows = await successRows('repo/setCredentialAutoMaterialize')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ credentialId, autoMaterialize: false })
    expect(rows[0]?.after).toEqual({ credentialId, autoMaterialize: true })

    const same = await rpc('repo/setCredentialAutoMaterialize', {
      repoId: shareRepoId,
      credentialId,
      enabled: true,
    })
    expect(same.status).toBe(200)
    expect(await successRows('repo/setCredentialAutoMaterialize')).toHaveLength(1)

    const removed = await rpc('repo/removeCredentialShare', {
      repoId: shareRepoId,
      credentialId,
    })
    expect(removed.status).toBe(200)
    rows = await successRows('repo/removeCredentialShare')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ credentialId })

    const again = await rpc('repo/removeCredentialShare', {
      repoId: shareRepoId,
      credentialId,
    })
    expect(again.status).toBe(200)
    expect(await successRows('repo/removeCredentialShare')).toHaveLength(1)
  })

  it('rejects embedded git credentials without leaking them into audit', async () => {
    const repoId = await createRepo('update-bad-url')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/update', {
      id: repoId,
      gitUrl: 'https://user:pass@example/x.git',
    })
    expect(response.status).toBe(400)
    expect(response.body.code).toBe('InvalidParams')
    expect(await successRows('repo/update')).toHaveLength(0)
    const leaked = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      ['%user:pass@%'],
    )
    expect(leaked[0]?.count).toBe(0)
  })

  it('writes a failure row for a rejected repo/update', async () => {
    const repoId = await createRepo('update-immutable')
    await target.query('DELETE FROM "auditEvents"')
    const response = await rpc('repo/update', { id: repoId, repoType: 'empty' })
    expect(response.status).toBe(409)
    expect(response.body.code).toBe('ImmutableField')
    const rows = await failureRows('repo/update')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      errorCode: 'ImmutableField',
      targetType: 'repo',
      targetId: String(repoId),
    })
  })

  it('rolls back repo/create when the audit insert fails (A-class fail-closed)', async () => {
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const response = await rpc('repo/create', {
        teamId: 1,
        name: 'atomic-case',
        repoType: 'git',
        gitUrl: 'git@example/atomic.git',
      })
      expect(response.status).toBe(500)
      expect(response.body.code).toBe('InternalError')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
    const rows = await target.query('SELECT id FROM "repos" WHERE name = $1', ['atomic-case'])
    expect(rows).toHaveLength(0)
  })
})

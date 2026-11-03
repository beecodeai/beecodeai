import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { resolveAuditActor } from '../../src/audit.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import type { HandlerCtx } from '../../src/rpc.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'TESTCODE'
const PASSWORD = 'password'
const WRONG = 'SuperSecret#123'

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
  errorMessage: string | null
  sourceIp: string | null
  before: unknown
  after: Record<string, unknown> | null
  requestId: string | null
}

describe.sequential('audit auth end-to-end', () => {
  let root = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp>
  let ownerId = 0

  async function post(
    method: string,
    body: unknown,
    options: { requestId?: string; sourceIp?: string; token?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.requestId !== undefined) headers['x-request-id'] = options.requestId
    if (options.sourceIp !== undefined) headers['x-beecodeai-client-ip'] = options.sourceIp
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`
    const response = await app.request(`/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  async function auditRows(action: string): Promise<AuditRow[]> {
    return target.query<AuditRow>('SELECT * FROM "auditEvents" WHERE action = $1 ORDER BY id', [
      action,
    ])
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-auth-'))
    target = await openTestDatabase('beecodeai_audit_auth')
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
    await provisionInitialOwner(deps.db.orm, Date.now())
    app = buildApp({ deps, router: createRouter() })
    // 认领只收 bootstrapCode + password；email/displayName 已不在 schema 里。
    const bootstrap = await post(
      'auth/bootstrap',
      { bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD },
      { sourceIp: '203.0.113.7' },
    )
    expect(bootstrap.status).toBe(200)
    ownerId = (bootstrap.body.user as { id: number }).id
    const login = await post('auth/login', { email: 'admin@beecodeai.local', password: PASSWORD })
    expect(login.status).toBe(200)
  })

  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  })

  beforeEach(async () => {
    await target.query('DELETE FROM "auditEvents"')
    deps.authRateLimiter.clear()
  })

  it('writes one login success row in the same transaction', async () => {
    const before = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "authSessions"',
    )
    const response = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: PASSWORD },
      { requestId: 'req-login-1', sourceIp: '203.0.113.7' },
    )
    expect(response.status).toBe(200)
    const sessionId = (response.body.authSession as { id: number }).id
    const rows = await auditRows('auth/login')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorAgentId: null,
      actorName: '管理员',
      targetType: 'user',
      targetId: 'admin@beecodeai.local',
      targetName: '管理员',
      outcome: 'success',
      errorCode: null,
      errorMessage: null,
      sourceIp: '203.0.113.7',
      requestId: 'req-login-1',
    })
    expect(rows[0]?.after).toEqual({ sessionId })
    const after = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "authSessions"',
    )
    expect(after[0]?.count).toBe((before[0]?.count ?? 0) + 1)
  })

  it('rolls back the session when the audit insert fails (A-class fail-closed)', async () => {
    const before = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "authSessions"',
    )
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const response = await post('auth/login', {
        email: 'admin@beecodeai.local',
        password: PASSWORD,
      })
      expect(response.status).toBe(500)
      expect(response.body.code).toBe('InternalError')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
    const after = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "authSessions"',
    )
    expect(after[0]?.count).toBe(before[0]?.count)
  })

  it('writes a failure row for a wrong password without recording the password', async () => {
    const response = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: WRONG },
      { requestId: 'req-fail-1', sourceIp: '203.0.113.8' },
    )
    expect(response.status).toBe(401)
    expect(response.body.code).toBe('PasswordIncorrect')
    const rows = await auditRows('auth/login')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: 'admin@beecodeai.local',
      outcome: 'failure',
      errorCode: 'PasswordIncorrect',
      errorMessage: '密码错误',
      sourceIp: '203.0.113.8',
      requestId: 'req-fail-1',
    })
    const leaked = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      [`%${WRONG}%`],
    )
    expect(leaked[0]?.count).toBe(0)
  })

  it('records an anonymous actor for an unknown email', async () => {
    const response = await post('auth/login', {
      email: 'nobody@example.test',
      password: PASSWORD,
    })
    expect(response.status).toBe(401)
    const rows = await auditRows('auth/login')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'anonymous',
      actorUserId: null,
      actorAgentId: null,
      targetId: 'nobody@example.test',
      outcome: 'failure',
      errorCode: 'AccountNotFound',
    })
  })

  it('does not audit InvalidParams or rate-limit rejections', async () => {
    const invalid = await post('auth/login', { email: 'admin@beecodeai.local' })
    expect(invalid.status).toBe(400)
    expect(await auditRows('auth/login')).toHaveLength(0)

    for (let index = 0; index < 10; index += 1) {
      const attempt = await post(
        'auth/login',
        { email: 'admin@beecodeai.local', password: WRONG },
        { sourceIp: '203.0.113.9' },
      )
      expect(attempt.status).toBe(401)
    }
    const blocked = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: WRONG },
      { sourceIp: '203.0.113.9' },
    )
    expect(blocked.status).toBe(429)
    expect(blocked.body.code).toBe('TooManyRequests')
    const rows = await auditRows('auth/login')
    expect(rows).toHaveLength(10)
    expect(rows.every((row) => row.errorCode === 'PasswordIncorrect')).toBe(true)
  })

  it('records logout once and only when a session is really revoked', async () => {
    const login = await post('auth/login', { email: 'admin@beecodeai.local', password: PASSWORD })
    const token = login.body.token as string
    const sessionId = (login.body.authSession as { id: number }).id
    await target.query('DELETE FROM "auditEvents"')

    const logout = await post(
      'auth/logout',
      {},
      { token, requestId: 'req-logout-1', sourceIp: '203.0.113.10' },
    )
    expect(logout.status).toBe(200)
    const rows = await auditRows('auth/logout')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(ownerId),
      outcome: 'success',
      sourceIp: '203.0.113.10',
      requestId: 'req-logout-1',
    })
    expect(rows[0]?.after).toEqual({ authSessionId: sessionId })

    const again = await post('auth/logout', {}, { token })
    expect(again.status).toBe(200)
    expect(await auditRows('auth/logout')).toHaveLength(1)
  })

  it('resolves human, agent, and unauthenticated audit actors', async () => {
    const base = { deps: { db: target.database }, requestId: 'actor' } as unknown as HandlerCtx
    await expect(
      resolveAuditActor({
        ...base,
        humanPrincipal: {
          audience: 'human',
          userId: ownerId,
          authSessionId: 1,
          isSuperAdmin: true,
        },
      }),
    ).resolves.toEqual({ type: 'user', userId: ownerId, name: '管理员' })
    await target.query(
      'INSERT INTO "computers" ("id","ownerUserId","name","createdAt","updatedAt") VALUES (9001,$1,$2,1,1)',
      [ownerId, 'C'],
    )
    await target.query(
      'INSERT INTO "agents" ("id","computerId","name","runtimeType","createdAt","updatedAt") VALUES (9001,9001,$1,$2,1,1)',
      ['Agent', 'claude'],
    )
    await expect(
      resolveAuditActor({
        ...base,
        agentPrincipal: {
          audience: 'computer',
          computerId: 9001,
          ownerIsReadOnly: false,
          sessionId: 1,
          taskId: 77,
          agentId: 9001,
        },
      }),
    ).resolves.toEqual({
      type: 'agent',
      agentId: 9001,
      ownerUserId: ownerId,
      taskId: 77,
      name: 'Agent',
    })
    await expect(resolveAuditActor(base)).resolves.toBeNull()
  })
})

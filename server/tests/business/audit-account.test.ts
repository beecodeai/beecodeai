import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'TESTCODE'
const OWNER_ACCOUNT = 'admin'
const MEMBER_EMAIL = 'member@example.test'
const INVITEE_EMAIL = 'invitee@example.test'
const PASSWORD = 'Owner#Pass2026alpha'
const NEW_PASSWORD = 'Owner#Pass2026beta'
const MEMBER_PASSWORD = 'Member#Pass2026alpha'
const MEMBER_PASSWORD_2 = 'Member#Pass2026beta'
const WRONG_PASSWORD = 'Wrong#Pass2026zzz'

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
  sourceIp: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  requestId: string | null
}

describe.sequential('audit account/auth end-to-end', () => {
  let root = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp>
  let ownerId = 0
  let memberId = 0
  let ownerToken = ''
  let bootstrapRows: AuditRow[] = []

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

  async function clearAudit(): Promise<void> {
    await target.query('DELETE FROM "auditEvents"')
  }

  /** 全库文本扫描：遍历 public 所有表，秘密字符串必须 0 命中。 */
  async function countLeaked(value: string): Promise<number> {
    const tables = await target.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    )
    let total = 0
    for (const { tablename } of tables) {
      const [row] = await target.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM "${tablename}" WHERE to_jsonb("${tablename}")::text LIKE $1`,
        [`%${value}%`],
      )
      total += row?.count ?? 0
    }
    return total
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-account-'))
    target = await openTestDatabase('beecodeai_audit_account')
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

    const bootstrap = await post(
      'auth/bootstrap',
      {
        bootstrapCode: BOOTSTRAP_CODE,
        account: OWNER_ACCOUNT,
        displayName: '管理员',
        password: PASSWORD,
      },
      { requestId: 'req-bootstrap', sourceIp: '203.0.113.1' },
    )
    expect(bootstrap.status).toBe(200)
    ownerId = (bootstrap.body.user as { id: number }).id
    bootstrapRows = await auditRows('auth/bootstrap')

    const login = await post(
      'auth/login',
      { account: OWNER_ACCOUNT, password: PASSWORD },
      { requestId: 'req-owner-login' },
    )
    expect(login.status).toBe(200)
    ownerToken = login.body.token as string

    // 预置一个普通成员供后续用例使用；其审计行会被 beforeEach 清掉。
    const invite = await post('user/createInvite', { account: MEMBER_EMAIL }, { token: ownerToken })
    expect(invite.status).toBe(200)
    const complete = await post('auth/completeInvite', {
      account: MEMBER_EMAIL,
      inviteCode: invite.body.inviteCode,
      displayName: 'Member',
      password: MEMBER_PASSWORD,
    })
    expect(complete.status).toBe(200)
    memberId = (complete.body.user as { id: number }).id
  })

  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  })

  beforeEach(async () => {
    await clearAudit()
    deps.authRateLimiter.clear()
  })

  it('records auth/bootstrap once with anonymous actor and no password/code', async () => {
    expect(bootstrapRows).toHaveLength(1)
    expect(bootstrapRows[0]).toMatchObject({
      actorType: 'anonymous',
      actorUserId: null,
      actorAgentId: null,
      action: 'auth/bootstrap',
      targetType: 'user',
      targetId: String(ownerId),
      targetName: '管理员',
      outcome: 'success',
      errorCode: null,
      sourceIp: '203.0.113.1',
      requestId: 'req-bootstrap',
    })
    expect(bootstrapRows[0]?.after).toEqual({
      userId: ownerId,
      account: OWNER_ACCOUNT,
      passwordSet: true,
    })
    const text = JSON.stringify(bootstrapRows[0])
    expect(text).not.toContain(PASSWORD)
    expect(text).not.toContain(BOOTSTRAP_CODE)
  })

  it('records auth/changePassword once and never stores passwords', async () => {
    const response = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      { token: ownerToken, requestId: 'req-chpw', sourceIp: '203.0.113.2' },
    )
    expect(response.status).toBe(200)
    const rows = await auditRows('auth/changePassword')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(ownerId),
      targetName: '管理员',
      outcome: 'success',
      sourceIp: '203.0.113.2',
      requestId: 'req-chpw',
    })
    expect(rows[0]?.before).toBeNull()
    expect(rows[0]?.after).toEqual({})
    expect(await countLeaked(PASSWORD)).toBe(0)
    expect(await countLeaked(NEW_PASSWORD)).toBe(0)
  })

  it('records user/createInvite and auth/completeInvite once each, no invite code', async () => {
    const invite = await post(
      'user/createInvite',
      { account: INVITEE_EMAIL },
      { token: ownerToken, requestId: 'req-invite', sourceIp: '203.0.113.3' },
    )
    expect(invite.status).toBe(200)
    const inviteCode = invite.body.inviteCode as string

    const inviteRows = await auditRows('user/createInvite')
    expect(inviteRows).toHaveLength(1)
    expect(inviteRows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'accountAction',
      targetId: INVITEE_EMAIL,
      targetName: INVITEE_EMAIL,
      outcome: 'success',
      requestId: 'req-invite',
    })
    expect(inviteRows[0]?.after).toEqual({ account: INVITEE_EMAIL })

    const complete = await post(
      'auth/completeInvite',
      {
        account: INVITEE_EMAIL,
        inviteCode,
        displayName: 'Invitee',
        password: MEMBER_PASSWORD,
      },
      { requestId: 'req-complete-invite', sourceIp: '203.0.113.4' },
    )
    expect(complete.status).toBe(200)
    const inviteeId = (complete.body.user as { id: number }).id
    const completeRows = await auditRows('auth/completeInvite')
    expect(completeRows).toHaveLength(1)
    expect(completeRows[0]).toMatchObject({
      actorType: 'anonymous',
      actorUserId: null,
      targetType: 'user',
      targetId: String(inviteeId),
      targetName: 'Invitee',
      outcome: 'success',
      requestId: 'req-complete-invite',
    })
    expect(completeRows[0]?.after).toEqual({
      account: INVITEE_EMAIL,
      displayName: 'Invitee',
    })
    expect(await countLeaked(inviteCode)).toBe(0)
    expect(await countLeaked(MEMBER_PASSWORD)).toBe(0)
  })

  it('records user/createPasswordReset and auth/completePasswordReset once each, no code', async () => {
    const reset = await post(
      'user/createPasswordReset',
      { userId: memberId },
      { token: ownerToken, requestId: 'req-reset', sourceIp: '203.0.113.5' },
    )
    expect(reset.status).toBe(200)
    const resetCode = reset.body.resetCode as string
    const createRows = await auditRows('user/createPasswordReset')
    expect(createRows).toHaveLength(1)
    expect(createRows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(memberId),
      targetName: 'Member',
      outcome: 'success',
      requestId: 'req-reset',
    })
    expect(createRows[0]?.after).toEqual({})

    const complete = await post(
      'auth/completePasswordReset',
      { account: MEMBER_EMAIL, resetCode, password: MEMBER_PASSWORD_2 },
      { requestId: 'req-complete-reset', sourceIp: '203.0.113.6' },
    )
    expect(complete.status).toBe(200)
    const completeRows = await auditRows('auth/completePasswordReset')
    expect(completeRows).toHaveLength(1)
    expect(completeRows[0]).toMatchObject({
      actorType: 'anonymous',
      targetType: 'user',
      targetId: String(memberId),
      targetName: 'Member',
      outcome: 'success',
      requestId: 'req-complete-reset',
    })
    expect(completeRows[0]?.after).toEqual({})
    expect(await countLeaked(resetCode)).toBe(0)
    expect(await countLeaked(MEMBER_PASSWORD_2)).toBe(0)
  })

  it('records user/setSuperAdmin only when the value actually changes', async () => {
    const promote = await post(
      'user/setSuperAdmin',
      { id: memberId, isSuperAdmin: true },
      { token: ownerToken, requestId: 'req-promote', sourceIp: '203.0.113.7' },
    )
    expect(promote.status).toBe(200)
    let rows = await auditRows('user/setSuperAdmin')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(memberId),
      targetName: 'Member',
      outcome: 'success',
      requestId: 'req-promote',
    })
    expect(rows[0]?.before).toEqual({ isSuperAdmin: false })
    expect(rows[0]?.after).toEqual({ isSuperAdmin: true })

    const noop = await post(
      'user/setSuperAdmin',
      { id: memberId, isSuperAdmin: true },
      { token: ownerToken },
    )
    expect(noop.status).toBe(200)
    expect(await auditRows('user/setSuperAdmin')).toHaveLength(1)

    const demote = await post(
      'user/setSuperAdmin',
      { id: memberId, isSuperAdmin: false },
      { token: ownerToken },
    )
    expect(demote.status).toBe(200)
    rows = await auditRows('user/setSuperAdmin')
    expect(rows).toHaveLength(2)
    expect(rows[1]?.before).toEqual({ isSuperAdmin: true })
    expect(rows[1]?.after).toEqual({ isSuperAdmin: false })
  })

  it('records user/disable once per status change', async () => {
    const disable = await post(
      'user/disable',
      { id: memberId, disabled: true },
      { token: ownerToken, requestId: 'req-disable', sourceIp: '203.0.113.8' },
    )
    expect(disable.status).toBe(200)
    let rows = await auditRows('user/disable')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(memberId),
      targetName: 'Member',
      outcome: 'success',
      requestId: 'req-disable',
    })
    expect(rows[0]?.before).toEqual({ status: 'active' })
    expect(rows[0]?.after).toEqual({ status: 'disabled' })

    const enable = await post(
      'user/disable',
      { id: memberId, disabled: false },
      { token: ownerToken },
    )
    expect(enable.status).toBe(200)
    rows = await auditRows('user/disable')
    expect(rows).toHaveLength(2)
    expect(rows[1]?.before).toEqual({ status: 'disabled' })
    expect(rows[1]?.after).toEqual({ status: 'active' })
  })

  it('records user/revokeSessions once', async () => {
    const response = await post(
      'user/revokeSessions',
      { userId: memberId },
      { token: ownerToken, requestId: 'req-revoke-sessions', sourceIp: '203.0.113.9' },
    )
    expect(response.status).toBe(200)
    const rows = await auditRows('user/revokeSessions')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'user',
      targetId: String(memberId),
      targetName: 'Member',
      outcome: 'success',
      requestId: 'req-revoke-sessions',
    })
    expect(rows[0]?.before).toBeNull()
    expect(rows[0]?.after).toEqual({})
  })

  it('records user/revokeAccountAction once and only when actually revoked', async () => {
    const reset = await post(
      'user/createPasswordReset',
      { userId: memberId },
      { token: ownerToken },
    )
    expect(reset.status).toBe(200)
    const actionId = reset.body.actionId as number

    const revoke = await post(
      'user/revokeAccountAction',
      { id: actionId },
      { token: ownerToken, requestId: 'req-revoke-action', sourceIp: '203.0.113.10' },
    )
    expect(revoke.status).toBe(200)
    const rows = await auditRows('user/revokeAccountAction')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorName: '管理员',
      targetType: 'accountAction',
      targetId: String(actionId),
      targetName: MEMBER_EMAIL,
      outcome: 'success',
      requestId: 'req-revoke-action',
    })
    expect(rows[0]?.before).toEqual({ actionType: 'password_reset', account: MEMBER_EMAIL })
    expect(rows[0]?.after).toBeNull()

    const again = await post('user/revokeAccountAction', { id: actionId }, { token: ownerToken })
    expect(again.status).toBe(200)
    expect(await auditRows('user/revokeAccountAction')).toHaveLength(1)
  })

  it('records failures for wrong password, invalid invite code, and last superadmin', async () => {
    const wrong = await post(
      'auth/changePassword',
      { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD },
      { token: ownerToken, requestId: 'req-chpw-fail', sourceIp: '203.0.113.11' },
    )
    expect(wrong.status).toBe(401)
    expect(wrong.body.code).toBe('CurrentPasswordIncorrect')
    const chpw = await auditRows('auth/changePassword')
    expect(chpw).toHaveLength(1)
    expect(chpw[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'user',
      targetId: String(ownerId),
      outcome: 'failure',
      errorCode: 'CurrentPasswordIncorrect',
      requestId: 'req-chpw-fail',
    })
    expect(await countLeaked(WRONG_PASSWORD)).toBe(0)

    const badInvite = await post('auth/completeInvite', {
      account: 'ghost@example.test',
      inviteCode: 'AAAAAAAAAAAA',
      displayName: 'Ghost',
      password: MEMBER_PASSWORD,
    })
    expect(badInvite.status).toBe(400)
    expect(badInvite.body.code).toBe('ActionCodeInvalid')
    const invite = await auditRows('auth/completeInvite')
    expect(invite).toHaveLength(1)
    expect(invite[0]).toMatchObject({
      actorType: 'anonymous',
      targetType: 'user',
      outcome: 'failure',
      errorCode: 'ActionCodeInvalid',
    })

    const lastAdmin = await post(
      'user/setSuperAdmin',
      { id: ownerId, isSuperAdmin: false },
      { token: ownerToken, requestId: 'req-last-admin' },
    )
    expect(lastAdmin.status).toBe(409)
    expect(lastAdmin.body.code).toBe('LastSuperAdmin')
    const setAdmin = await auditRows('user/setSuperAdmin')
    expect(setAdmin).toHaveLength(1)
    expect(setAdmin[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'user',
      targetId: String(ownerId),
      outcome: 'failure',
      errorCode: 'LastSuperAdmin',
    })
    const [ownerRow] = await target.query<{ isSuperAdmin: boolean }>(
      'SELECT "isSuperAdmin" FROM users WHERE id = $1',
      [ownerId],
    )
    expect(ownerRow?.isSuperAdmin).toBe(true)
  })

  it('rolls back the business change when the audit insert fails (A-class fail-closed)', async () => {
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const response = await post(
        'user/setSuperAdmin',
        { id: memberId, isSuperAdmin: true },
        { token: ownerToken },
      )
      expect(response.status).toBe(500)
      expect(response.body.code).toBe('InternalError')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
    const [row] = await target.query<{ isSuperAdmin: boolean }>(
      'SELECT "isSuperAdmin" FROM users WHERE id = $1',
      [memberId],
    )
    expect(row?.isSuperAdmin).toBe(false)
  })
})

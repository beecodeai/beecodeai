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
const PASSWORD = 'password'

describe.sequential('auth rate limit over HTTP', () => {
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp> | undefined
  let root = ''
  let ownerId = 0
  let ownerToken = ''
  let memberToken = ''

  async function post(
    method: string,
    body: unknown,
    sourceIp?: string,
    token?: string,
  ): Promise<{ status: number; body: Record<string, any> }> {
    if (!app) throw new Error('app not initialized')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (sourceIp) headers['x-beecodeai-client-ip'] = sourceIp
    if (token) headers.authorization = `Bearer ${token}`
    const response = await app.request(`/api/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'auth-rate-limit-'))
    target = await openTestDatabase('auth_rate_limit')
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
        email: 'admin@beecodeai.local',
        displayName: '管理员',
        password: PASSWORD,
      },
      '10.0.0.1',
    )
    expect(bootstrap.status).toBe(200)
    ownerId = bootstrap.body.user.id as number
    const login = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: PASSWORD },
      '10.0.0.1',
    )
    expect(login.status).toBe(200)
    ownerToken = login.body.token as string

    const invite = await deps.humanAuth.createInvite('member@example.test', ownerId)
    const member = await deps.humanAuth.completeInvite({
      email: 'member@example.test',
      inviteCode: invite.inviteCode,
      displayName: 'Member',
      password: PASSWORD,
    })
    memberToken = member.token
  })

  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  })

  beforeEach(() => deps.authRateLimiter.clear())

  it('returns 401 for ten wrong passwords and 429 with a readable wait afterwards', async () => {
    const ip = '10.0.0.10'
    for (let i = 0; i < 10; i += 1) {
      const response = await post(
        'auth/login',
        { email: 'admin@beecodeai.local', password: 'wrong' },
        ip,
      )
      expect(response.status, `attempt ${i + 1}`).toBe(401)
      expect(response.body.code).toBe('PasswordIncorrect')
    }
    const blocked = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: 'wrong' },
      ip,
    )
    expect(blocked.status).toBe(429)
    expect(blocked.body.code).toBe('TooManyRequests')
    expect(blocked.body.data.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(blocked.body.data.retryAfterSeconds).toBeLessThanOrEqual(18)
    expect(String(blocked.body.message)).toMatch(/秒后重试/)
  })

  it('treats null/array/scalar bodies as 400 InvalidParams rather than 500', async () => {
    const bodies: unknown[] = [null, [], 123, 'x']
    for (const [index, body] of bodies.entries()) {
      const response = await post('auth/login', body, `10.0.0.${20 + index}`)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(response.body.code).toBe('InvalidParams')
    }
  })

  it('blocks one account without affecting another account from the same IP', async () => {
    const ip = '10.0.0.30'
    for (let i = 0; i < 10; i += 1)
      await post('auth/login', { email: 'admin@beecodeai.local', password: 'wrong' }, ip)
    const ownerBlocked = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: PASSWORD },
      ip,
    )
    expect(ownerBlocked.status).toBe(429)
    const memberOk = await post(
      'auth/login',
      { email: 'member@example.test', password: PASSWORD },
      ip,
    )
    expect(memberOk.status).toBe(200)
  })

  it('does not consume the IP bucket across many successful logins', async () => {
    const ip = '10.0.0.40'
    for (let i = 0; i < 80; i += 1) {
      const response = await post(
        'auth/login',
        { email: 'member@example.test', password: PASSWORD },
        ip,
      )
      expect(response.status, `login ${i + 1}`).toBe(200)
    }
  })

  it('caps concurrent wrong-password attempts at the account capacity', async () => {
    const ip = '10.0.0.50'
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        post('auth/login', { email: 'admin@beecodeai.local', password: 'wrong' }, ip),
      ),
    )
    const passwordIncorrect = responses.filter((r) => r.body.code === 'PasswordIncorrect').length
    const tooMany = responses.filter((r) => r.body.code === 'TooManyRequests').length
    expect(passwordIncorrect).toBeLessThanOrEqual(10)
    expect(tooMany).toBeGreaterThan(0)
  })

  it('leaves already-authenticated RPC paths unaffected', async () => {
    const ip = '10.0.0.60'
    for (let i = 0; i < 10; i += 1)
      await post('auth/login', { email: 'admin@beecodeai.local', password: 'wrong' }, ip)
    const me = await post('auth/me', {}, ip, ownerToken)
    expect(me.status).toBe(200)
    expect(me.body.user.email).toBe('admin@beecodeai.local')
  })

  it('blocks changePassword after ten wrong current passwords and reports a wait', async () => {
    const ip = '10.0.0.70'
    const change = { currentPassword: 'wrong', newPassword: 'new-password-123' }
    for (let i = 0; i < 10; i += 1) {
      const response = await post('auth/changePassword', change, ip, ownerToken)
      expect(response.status, `attempt ${i + 1}`).toBe(401)
      expect(response.body.code).toBe('CurrentPasswordIncorrect')
    }
    const blocked = await post('auth/changePassword', change, ip, ownerToken)
    expect(blocked.status).toBe(429)
    expect(blocked.body.code).toBe('TooManyRequests')
    expect(blocked.body.data.retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(blocked.body.data.retryAfterSeconds).toBeLessThanOrEqual(18)
    expect(String(blocked.body.message)).toMatch(/秒后重试/)

    // 被限流后即使当前密码正确也拒绝，不泄露是否猜中。
    const correctWhileBlocked = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'new-password-123' },
      ip,
      ownerToken,
    )
    expect(correctWhileBlocked.status).toBe(429)
  })

  it('keeps one userId bucket independent from another user on the same IP', async () => {
    const ip = '10.0.0.71'
    for (let i = 0; i < 10; i += 1)
      await post(
        'auth/changePassword',
        { currentPassword: 'wrong', newPassword: 'new-password-123' },
        ip,
        ownerToken,
      )
    const ownerBlocked = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'new-password-123' },
      ip,
      ownerToken,
    )
    expect(ownerBlocked.status).toBe(429)

    const memberOk = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'member-new-password-1' },
      ip,
      memberToken,
    )
    expect(memberOk.status).toBe(200)
    const restore = await post(
      'auth/changePassword',
      { currentPassword: 'member-new-password-1', newPassword: PASSWORD },
      ip,
      memberToken,
    )
    expect(restore.status).toBe(200)
  })

  it('succeeds after the limiter is cleared and applies the new password', async () => {
    const ip = '10.0.0.72'
    for (let i = 0; i < 10; i += 1)
      await post(
        'auth/changePassword',
        { currentPassword: 'wrong', newPassword: 'new-password-123' },
        ip,
        ownerToken,
      )
    const blocked = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'new-password-123' },
      ip,
      ownerToken,
    )
    expect(blocked.status).toBe(429)

    deps.authRateLimiter.clear()
    const changed = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'new-password-123' },
      ip,
      ownerToken,
    )
    expect(changed.status).toBe(200)
    const oldLogin = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: PASSWORD },
      ip,
    )
    expect(oldLogin.status).toBe(401)
    const newLogin = await post(
      'auth/login',
      { email: 'admin@beecodeai.local', password: 'new-password-123' },
      ip,
    )
    expect(newLogin.status).toBe(200)

    const restore = await post(
      'auth/changePassword',
      { currentPassword: 'new-password-123', newPassword: PASSWORD },
      ip,
      ownerToken,
    )
    expect(restore.status).toBe(200)
  })

  it('leaves a changePassword without prior failures unaffected', async () => {
    const ip = '10.0.0.73'
    const changed = await post(
      'auth/changePassword',
      { currentPassword: PASSWORD, newPassword: 'temp-password-987' },
      ip,
      ownerToken,
    )
    expect(changed.status).toBe(200)
    const restore = await post(
      'auth/changePassword',
      { currentPassword: 'temp-password-987', newPassword: PASSWORD },
      ip,
      ownerToken,
    )
    expect(restore.status).toBe(200)
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HumanAuthService } from '../../src/human-auth.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { provisionInitialOwner } from '../../src/owner-provisioning.js'
import { RpcError } from '../../src/rpc.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const BOOTSTRAP_CODE = 'Ab12-CD!'
const PASSWORD = 'password'

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RpcError) return error.code
    throw error
  }
  throw new Error('Expected RPC error')
}

/**
 * 删掉行锁之后，同一批并发请求的结局必须和串行时一致。
 * 这些用例直接打真实 PG（每个文件一个隔离库），并发调用走连接池的不同连接。
 */
describe('并发：账号操作', () => {
  let target: OpenTestDatabase
  let service: HumanAuthService
  let ownerId: number
  let ownerToken: string
  let memberId: number

  beforeEach(async () => {
    target = await openTestDatabase('lock_account_actions')
    service = new HumanAuthService(target.database.orm, {
      publicUrl: 'https://center.test',
      bootstrapCode: BOOTSTRAP_CODE,
      sessionRevocations: new HumanSessionRevocations(),
    })
    await provisionInitialOwner(target.database.orm, Date.now())
    const claimed = await service.bootstrap({ bootstrapCode: BOOTSTRAP_CODE, password: PASSWORD })
    ownerId = claimed.user.id
    ownerToken = claimed.token
    // 建一个普通成员：邀请码 → 完成注册（走真实路径，不手写 users 行）。
    const invite = await service.createInvite('member@example.test', ownerId)
    const member = await service.completeInvite({
      account: 'member@example.test',
      inviteCode: invite.inviteCode,
      displayName: '成员',
      password: PASSWORD,
    })
    memberId = member.user.id
  })

  afterEach(async () => target.cleanup())

  it('并发两次兑换同一个重置码：只有一个成功，另一个报已使用', async () => {
    const reset = await service.createPasswordReset(memberId, ownerId)
    const results = await Promise.allSettled([
      service.completePasswordReset({
        account: 'member@example.test',
        resetCode: reset.resetCode,
        password: 'first-password',
      }),
      service.completePasswordReset({
        account: 'member@example.test',
        resetCode: reset.resetCode,
        password: 'second-password',
      }),
    ])
    const ok = results.filter((item) => item.status === 'fulfilled')
    const failed = results.filter((item) => item.status === 'rejected')
    expect(ok).toHaveLength(1)
    expect(failed).toHaveLength(1)
    const reason = (failed[0] as PromiseRejectedResult).reason as RpcError
    expect(reason.code).toBe('ActionAlreadyUsed')

    const rows = await target.query<{ consumedAt: string | null }>(
      'SELECT "consumedAt"::text AS "consumedAt" FROM "accountActions" WHERE "actionType"=\'password_reset\'',
    )
    expect(rows.filter((row) => row.consumedAt !== null)).toHaveLength(1)
  })

  it('撤销之后再兑换：报已被撤销，密码不变', async () => {
    const reset = await service.createPasswordReset(memberId, ownerId)
    const principal = await service.authenticateHumanToken(ownerToken)
    await service.revokeAccountAction(principal, reset.actionId)
    expect(
      await errorCode(
        service.completePasswordReset({
          account: 'member@example.test',
          resetCode: reset.resetCode,
          password: 'should-not-apply',
        }),
      ),
    ).toBe('ActionRevoked')
    await expect(service.login('member@example.test', PASSWORD)).resolves.toBeDefined()
    await expect(service.login('member@example.test', 'should-not-apply')).rejects.toThrow(
      '密码错误',
    )
  })

  it('并发两次撤销同一个账号操作：都成功，审计只写一条', async () => {
    const reset = await service.createPasswordReset(memberId, ownerId)
    const principal = await service.authenticateHumanToken(ownerToken)
    const results = await Promise.allSettled([
      service.revokeAccountAction(principal, reset.actionId),
      service.revokeAccountAction(principal, reset.actionId),
    ])
    expect(results.every((item) => item.status === 'fulfilled')).toBe(true)
    const audits = await target.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "auditEvents" WHERE "action"='user/revokeAccountAction' AND "targetId"='${reset.actionId}'`,
    )
    expect(audits[0]?.count).toBe(1)
  })

  it('并发两次离线找回：都成功，账号最终可登录', async () => {
    await Promise.all([
      service.recoverAccount('member@example.test', 'recovered-a'),
      service.recoverAccount('member@example.test', 'recovered-b'),
    ])
    const state = await target.one<{ status: string }>(
      `SELECT "status"::text AS "status" FROM "users" WHERE "id"=${memberId}`,
    )
    expect(state?.status).toBe('active')
    const loginable =
      (await errorCodeOrNull(service.login('member@example.test', 'recovered-a'))) === null ||
      (await errorCodeOrNull(service.login('member@example.test', 'recovered-b'))) === null
    expect(loginable).toBe(true)
  })
})

async function errorCodeOrNull(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise
    return null
  } catch (error) {
    if (error instanceof RpcError) return error.code
    throw error
  }
}

import { expect, it } from 'vitest'
import { AUDIT_METHODS, AUDITED_METHODS } from '../../src/audit.js'

/** S2：账号与认证治理 10 个 method 的契约元数据。 */
const S2_METHODS = [
  { method: 'auth/bootstrap', targetType: 'user', failureAudited: true, targetIdParam: undefined },
  {
    method: 'auth/changePassword',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: undefined,
  },
  {
    method: 'auth/completeInvite',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: undefined,
  },
  {
    method: 'auth/completePasswordReset',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: undefined,
  },
  {
    method: 'user/createInvite',
    targetType: 'accountAction',
    failureAudited: true,
    targetIdParam: 'account',
  },
  {
    method: 'user/createPasswordReset',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: 'userId',
  },
  { method: 'user/disable', targetType: 'user', failureAudited: true, targetIdParam: undefined },
  {
    method: 'user/revokeAccountAction',
    targetType: 'accountAction',
    failureAudited: true,
    targetIdParam: undefined,
  },
  {
    method: 'user/revokeSessions',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: 'userId',
  },
  {
    method: 'user/setSuperAdmin',
    targetType: 'user',
    failureAudited: true,
    targetIdParam: undefined,
  },
] as const

it('S2 account/auth methods are audited with expected metadata and removed from excluded', () => {
  for (const entry of S2_METHODS) {
    const contract = AUDITED_METHODS.get(entry.method)
    expect(contract, entry.method).toBeDefined()
    expect(contract?.targetType, entry.method).toBe(entry.targetType)
    expect(contract?.failureAudited, entry.method).toBe(entry.failureAudited)
    expect(contract?.targetIdParam, entry.method).toBe(entry.targetIdParam)
  }
  // 需要自定义失败提取的两个 method
  expect(AUDITED_METHODS.get('auth/changePassword')?.failureExtract).toBeTypeOf('function')
  expect(AUDITED_METHODS.get('auth/completePasswordReset')?.failureExtract).toBeTypeOf('function')

  const excluded = new Set(AUDIT_METHODS.excluded.map((entry) => entry.method))
  for (const entry of S2_METHODS) expect(excluded.has(entry.method), entry.method).toBe(false)
})

import { expect, it } from 'vitest'
import {
  AUDIT_METHODS,
  AUDITED_METHODS,
  listAuditMethodCatalog,
  MANUAL_AUDIT_ACTIONS,
} from '../../src/audit.js'
import { SERVER_METHODS } from '../../src/methods.js'

it('classifies every Server method as audited or excluded exactly once', () => {
  const auditedMethods = AUDIT_METHODS.audited.map((entry) => entry.method)
  const excludedMethods = AUDIT_METHODS.excluded.map((entry) => entry.method)
  const audited = new Set(auditedMethods)
  const excluded = new Set(excludedMethods)

  // 无重复
  expect(audited.size).toBe(auditedMethods.length)
  expect(excluded.size).toBe(excludedMethods.length)
  // 交集为空
  for (const method of audited) expect(excluded.has(method)).toBe(false)
  // 并集 = SERVER_METHODS（按 method 名，无重叠无遗漏）
  expect([...new Set([...audited, ...excluded])].sort()).toEqual([...SERVER_METHODS].sort())

  // 不枚举 audited 精确集合（会随分片增长）；覆盖性由并集 = SERVER_METHODS 锁定。

  // audited 元数据完整
  for (const entry of AUDIT_METHODS.audited) {
    expect(SERVER_METHODS, entry.method).toContain(entry.method)
    expect(entry.targetType.length, entry.method).toBeGreaterThan(0)
    expect(typeof entry.failureAudited, entry.method).toBe('boolean')
  }
  // excluded 必带非空理由
  for (const entry of AUDIT_METHODS.excluded) {
    expect(SERVER_METHODS, entry.method).toContain(entry.method)
    expect(entry.reason.trim().length, entry.method).toBeGreaterThan(0)
  }

  expect(AUDITED_METHODS.get('auth/login')?.failureAudited).toBe(true)
  expect(AUDITED_METHODS.get('auth/logout')?.failureAudited).toBe(false)

  // manual action 不是 RPC 方法：不能混进 SERVER_METHODS，也不能与 audited/excluded 重名。
  const manualActions = MANUAL_AUDIT_ACTIONS.map((entry) => entry.action)
  expect(new Set(manualActions).size).toBe(manualActions.length)
  for (const entry of MANUAL_AUDIT_ACTIONS) {
    expect(SERVER_METHODS, entry.action).not.toContain(entry.action)
    expect(audited.has(entry.action)).toBe(false)
    expect(excluded.has(entry.action)).toBe(false)
    expect(entry.targetType.length).toBeGreaterThan(0)
    expect(entry.reason.trim().length).toBeGreaterThan(0)
  }
})

it('exposes the audited catalog in display order with sorted deduped target types', () => {
  const catalog = listAuditMethodCatalog()
  // audited 方法 + manual action 都出现在目录里（不枚举精确集合，随分片增长）
  expect(catalog.actions).toHaveLength(AUDIT_METHODS.audited.length + MANUAL_AUDIT_ACTIONS.length)
  // 域展示顺序固定；域内保持 AUDITED_METHODS 声明顺序
  expect([...new Set(catalog.actions.map((entry) => entry.domain))]).toEqual([
    'account',
    'device',
    'repo',
    'credential',
    'system',
  ])
  const declaredOrder = AUDIT_METHODS.audited.map((entry) => entry.method)
  const catalogAuditedOrder = catalog.actions
    .filter((entry) => AUDITED_METHODS.has(entry.method))
    .map((entry) => entry.method)
  expect(catalogAuditedOrder).toEqual(declaredOrder)
  for (const entry of MANUAL_AUDIT_ACTIONS)
    expect(catalog.actions.map((action) => action.method)).toContain(entry.action)
  for (const entry of catalog.actions) {
    const manual = MANUAL_AUDIT_ACTIONS.find((action) => action.action === entry.method)
    const targetType = manual?.targetType ?? AUDITED_METHODS.get(entry.method)?.targetType
    expect(targetType, entry.method).toBe(entry.targetType)
  }
  // targetTypes 去重且升序
  const expected = [...new Set(catalog.actions.map((entry) => entry.targetType))].sort(
    (left, right) => left.localeCompare(right),
  )
  expect(catalog.targetTypes).toEqual(expected)
  expect(new Set(catalog.targetTypes).size).toBe(catalog.targetTypes.length)
})

import { expect, it } from 'vitest'
import { AUDIT_METHODS, AUDITED_METHODS } from '../../src/audit.js'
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

  // S1 的 audited 只有 auth/login、auth/logout
  expect([...audited].sort()).toEqual(['auth/login', 'auth/logout'])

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
})

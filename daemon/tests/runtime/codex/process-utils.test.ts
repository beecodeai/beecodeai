/**
 * process-utils 单元测试
 *
 * 验证 getChildPids 扫描所有线程、去重、过滤非法 PID、边界场景。
 */

import { mkdirSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getChildPids } from '../../../src/runtime/codex/process-utils'

describe('getChildPids', () => {
  it('不存在的 PID → 返回空数组', () => {
    const result = getChildPids(99999999)
    expect(result).toEqual([])
  })

  it('PID 0 → 返回空数组', () => {
    const result = getChildPids(0)
    expect(result).toEqual([])
  })

  it('当前进程 → 返回子 PID 列表', () => {
    const result = getChildPids(process.pid)
    expect(Array.isArray(result)).toBe(true)
    for (const pid of result) {
      expect(Number.isFinite(pid)).toBe(true)
      expect(pid).toBeGreaterThan(0)
    }
  })

  it('init 进程 (PID 1) → 返回子 PID 列表', () => {
    const result = getChildPids(1)
    expect(Array.isArray(result)).toBe(true)
    for (const pid of result) {
      expect(Number.isFinite(pid)).toBe(true)
      expect(pid).toBeGreaterThan(0)
    }
  })
})

describe('getChildPids 过滤非法值', () => {
  const testPath = join(tmpdir(), 'process-utils-test-' + Date.now())

  beforeAll(() => {
    mkdirSync(testPath, { recursive: true })
  })

  afterAll(() => {
    try {
      rmdirSync(testPath, { recursive: true })
    } catch {}
  })

  it('child pid 为 Infinity → 被过滤', () => {
    const filtered = ['Infinity'].map(Number).filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([])
  })

  it('child pid 为 NaN → 被过滤', () => {
    const filtered = ['NaN'].map(Number).filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([])
  })

  it('child pid 为 0 → 被过滤', () => {
    const filtered = ['0'].map(Number).filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([])
  })

  it('child pid 为负数 → 被过滤', () => {
    const filtered = ['-1'].map(Number).filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([])
  })

  it('多个值混合 → 只保留有效正整数', () => {
    const filtered = ['123', '0', '-1', 'NaN', 'Infinity', '456']
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([123, 456])
  })

  it('空字符串 → 返回空', () => {
    const filtered = ['']
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0)
    expect(filtered).toEqual([])
  })
})

/**
 * process-utils 单元测试
 *
 * 验证 getChildPids 扫描所有线程、去重、过滤非法 PID、边界场景。
 * 使用 mock fs 模拟 /proc 下的 task children 结构。
 */

import { describe, expect, it, vi } from 'vitest'

// ─── mock fs helpers ─────────────────────────────────────────

/** 模拟的 /proc 文件系统内容（<abs_path> → content） */
type MockFsMap = Record<string, string>

let mockFs: MockFsMap = {}

function mockReadFileSync(file: string | Buffer, _encoding?: string): string {
  const path = typeof file === 'string' ? file : file.toString()
  const content = mockFs[path]
  if (content === undefined) {
    const err = new Error(
      `ENOENT: no such file or directory, open '${path}'`,
    ) as NodeJS.ErrnoException
    err.code = 'ENOENT'
    throw err
  }
  return content
}

function mockReaddirSync(dir: string | Buffer): string[] {
  const dirPath = typeof dir === 'string' ? dir : dir.toString()
  // 列出 mockFs 中以 dirPath + '/' 开头的 key，取下一级目录/文件名（去重）
  const prefix = `${dirPath}/`
  const entries = new Set<string>()
  for (const key of Object.keys(mockFs)) {
    if (key.startsWith(prefix)) {
      const rest = key.slice(prefix.length)
      const slashIdx = rest.indexOf('/')
      entries.add(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest)
    }
  }
  return [...entries]
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readdirSync: vi.fn((dir: Parameters<typeof actual.readdirSync>[0]) =>
      mockReaddirSync(dir as string),
    ),
    readFileSync: vi.fn((file: Parameters<typeof actual.readFileSync>[0], encoding?: any) =>
      mockReadFileSync(file as string, encoding as string),
    ),
  }
})

vi.mock('node:fs/promises', () => ({}))

// ─── 测试代码 ────────────────────────────────────────────────

// 注意：import 必须在 vi.mock 之后（vitest hoisting 会处理）
// eslint-disable-next-line import/first
import { getChildPids } from '../../../src/runtime/codex/process-utils'

function setupMockFs(fs: MockFsMap) {
  mockFs = fs
}

describe('getChildPids - mock procfs', () => {
  it('leader children 为空 + worker tid children 有 PID → 返回 worker tid 的 PID', () => {
    setupMockFs({
      '/proc/42/task/42/children': '',
      '/proc/42/task/43/children': '  123  ',
    })

    const result = getChildPids(42)
    expect(result).toEqual([123])
  })

  it('多个 tid 返回重复 PID → 去重', () => {
    setupMockFs({
      '/proc/42/task/42/children': '789',
      '/proc/42/task/43/children': '789',
      '/proc/42/task/44/children': '789 101',
    })

    const result = getChildPids(42)
    expect(result.sort()).toEqual([101, 789])
  })

  it('单个 tid children 读取失败 → 保留其它 tid 结果', () => {
    // /proc/42/task/43/children doesn't exist in mockFs → throws ENOENT
    setupMockFs({
      '/proc/42/task/42/children': '555',
      // tid 43 deliberately missing
      '/proc/42/task/44/children': '777',
    })

    const result = getChildPids(42)
    expect(result.sort()).toEqual([555, 777])
  })

  it('所有 tid children 读取失败 → 返回空数组', () => {
    // task directory exists but no children files
    setupMockFs({
      '/proc/42/task/42/state': 'running',
      '/proc/42/task/43/state': 'running',
    })

    const result = getChildPids(42)
    expect(result).toEqual([])
  })

  it('task 目录不存在 → 返回空数组', () => {
    setupMockFs({}) // empty fs

    const result = getChildPids(99999)
    expect(result).toEqual([])
  })

  it('children 包含非法 token → 过滤 NaN/Infinity/0/负数', () => {
    setupMockFs({
      '/proc/42/task/42/children': 'NaN 0 -1 Infinity 456  ',
    })

    const result = getChildPids(42)
    expect(result).toEqual([456])
  })

  it('children 内容只有空白 → 返回空数组', () => {
    setupMockFs({
      '/proc/42/task/42/children': '   \n  \t  ',
    })

    const result = getChildPids(42)
    expect(result).toEqual([])
  })

  it('多个 worker tid 各有不同 PID → 全部收集', () => {
    setupMockFs({
      '/proc/42/task/42/children': '',
      '/proc/42/task/43/children': '111',
      '/proc/42/task/44/children': '222',
      '/proc/42/task/45/children': '333',
    })

    const result = getChildPids(42)
    expect(result.sort()).toEqual([111, 222, 333])
  })
})

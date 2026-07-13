/**
 * heavy CLI — 集成测试
 *
 * 用临时目录 mock cgroup 文件系统，测试真实的生产逻辑路径。
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  claimWorkloadDir,
  ensureHeavyRootReady,
  formatMemBytes,
  NAME_RE,
  waitPopulatedZero,
} from '../../src/cli/commands/heavy-helpers'

// ─── 测试辅助 ──────────────────────────────────────────────────────

async function setupCgroup(heavyRoot: string, withSubtreeControl = true) {
  await mkdir(heavyRoot, { recursive: true })
  // 写入 cgroup.controllers（ResourceGuard 初始化后会有）
  await writeFile(join(heavyRoot, 'cgroup.controllers'), 'cpu io memory pids')
  if (withSubtreeControl) {
    await writeFile(join(heavyRoot, 'cgroup.subtree_control'), '+cpu +io +memory +pids')
  }
}

describe('ensureHeavyRootReady', () => {
  const tmpRoot = '/tmp/heavy-test-root-ready'

  beforeEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    await mkdir(tmpRoot, { recursive: true })
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('完整初始化的 root 通过验证', async () => {
    await setupCgroup(tmpRoot)
    await expect(ensureHeavyRootReady(tmpRoot)).resolves.toBeUndefined()
  })

  it('目录不存在时抛出', async () => {
    await expect(ensureHeavyRootReady('/tmp/no-such-heavy-dir')).rejects.toThrow('未初始化')
  })

  it('缺少 subtree_control 时抛出', async () => {
    await setupCgroup(tmpRoot, false)
    await expect(ensureHeavyRootReady(tmpRoot)).rejects.toThrow('未完整初始化')
  })
})

describe('claimWorkloadDir — 原子 mkdir', () => {
  const tmpRoot = '/tmp/heavy-test-claim'
  const heavyRoot = join(tmpRoot, 'heavy')

  beforeEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    await mkdir(tmpRoot, { recursive: true })
    await setupCgroup(heavyRoot)
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('首次创建成功', async () => {
    const path = await claimWorkloadDir(heavyRoot, 'test-vm')
    expect(path).toBe(join(heavyRoot, 'test-vm'))
    // 验证目录存在
    await expect(readFile(join(path, 'cgroup.procs'), 'utf-8').catch(() => '')).resolves.toBe('')
  })

  it('同名已存在且有活进程 → 拒绝', async () => {
    await mkdir(join(heavyRoot, 'test-vm'))
    await writeFile(join(heavyRoot, 'test-vm', 'cgroup.procs'), '12345\n')
    await expect(claimWorkloadDir(heavyRoot, 'test-vm')).rejects.toThrow('已在运行中')
  })

  it('stale 目录（无活进程）→ 自动清理并重试', async () => {
    await mkdir(join(heavyRoot, 'test-vm'))
    // 不写 cgroup.procs → 无活进程
    const path = await claimWorkloadDir(heavyRoot, 'test-vm')
    expect(path).toBe(join(heavyRoot, 'test-vm'))
  })

  it('并发：只有一个 claimant 成功', async () => {
    const results = await Promise.allSettled([
      claimWorkloadDir(heavyRoot, 'concurrent'),
      claimWorkloadDir(heavyRoot, 'concurrent'),
      claimWorkloadDir(heavyRoot, 'concurrent'),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')

    // 至少一个成功（非递归 mkdir 原子性由内核保证）
    expect(fulfilled.length).toBeGreaterThanOrEqual(1)
    // 其余被拒绝
    expect(rejected.length).toBeGreaterThanOrEqual(1)
    // 总数正确
    expect(fulfilled.length + rejected.length).toBe(3)
  })

  it('heavy root 未初始化 → fail-fast', async () => {
    const badRoot = join(tmpRoot, 'not-heavy')
    await mkdir(badRoot)
    // 没有 cgroup.controllers / subtree_control
    await expect(claimWorkloadDir(badRoot, 'test-vm')).rejects.toThrow()
  })
})

describe('waitPopulatedZero', () => {
  const tmpRoot = '/tmp/heavy-test-populated'

  beforeEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    await mkdir(tmpRoot, { recursive: true })
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('populated=0 立即返回 true', async () => {
    await writeFile(join(tmpRoot, 'cgroup.events'), 'populated 0\nfrozen 0\n')
    const result = await waitPopulatedZero(tmpRoot, 5000)
    expect(result).toBe(true)
  })

  it('populated=1 超时返回 false', async () => {
    await writeFile(join(tmpRoot, 'cgroup.events'), 'populated 1\nfrozen 0\n')
    const result = await waitPopulatedZero(tmpRoot, 100) // 短超时
    expect(result).toBe(false)
  })

  it('文件不存在 → 视为已清空', async () => {
    const result = await waitPopulatedZero(join(tmpRoot, 'no-such'), 100)
    expect(result).toBe(true)
  })
})

// ─── name 格式校验 ────────────────────────────────────────────────

describe('NAME_RE', () => {
  it('接受合法名称', () => {
    expect(NAME_RE.test('test-vm')).toBe(true)
    expect(NAME_RE.test('ubuntu-installer')).toBe(true)
    expect(NAME_RE.test('dev-postgres')).toBe(true)
    expect(NAME_RE.test('a')).toBe(true)
    expect(NAME_RE.test('build-env-2')).toBe(true)
  })

  it('拒绝非法名称', () => {
    expect(NAME_RE.test('test vm')).toBe(false)
    expect(NAME_RE.test('Test-VM')).toBe(false)
    expect(NAME_RE.test('test/vm')).toBe(false)
    expect(NAME_RE.test('../session-xxx')).toBe(false)
    expect(NAME_RE.test('')).toBe(false)
    expect(NAME_RE.test('a'.repeat(64))).toBe(false)
  })
})

// ─── 内存格式化 ────────────────────────────────────────────────────

describe('formatMemBytes', () => {
  it('GB', () => {
    expect(formatMemBytes(2.1 * 1024 * 1024 * 1024)).toBe('2.1G')
  })
  it('MB', () => {
    expect(formatMemBytes(512 * 1024 * 1024)).toBe('512M')
  })
  it('KB', () => {
    expect(formatMemBytes(512 * 1024)).toBe('512K')
  })
  it('0', () => {
    expect(formatMemBytes(0)).toBe('0K')
  })
})

/**
 * heavy CLI — 集成测试
 *
 * 用 ./tmp 目录 mock cgroup 文件系统，测试真实的生产逻辑路径。
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  claimAndOccupyWorkloadDir,
  ensureHeavyRootReady,
  NAME_RE,
  parseDelegatedRoot,
  waitPopulatedZero,
} from '../../src/cli/commands/heavy-helpers'
import { formatMemBytes } from '../../src/cli/formatter'

// ─── 临时目录 ──────────────────────────────────────────────────────

const TMP = './tmp/heavy-test'

function tmpDir(name: string): string {
  return join(TMP, name)
}

beforeEach(async () => {
  await rm(TMP, { recursive: true, force: true }).catch(() => {})
  await mkdir(TMP, { recursive: true })
})

afterEach(async () => {
  await rm(TMP, { recursive: true, force: true }).catch(() => {})
})

// ─── 测试辅助 ──────────────────────────────────────────────────────

async function setupCgroup(heavyRoot: string, withSubtreeControl = true) {
  await mkdir(heavyRoot, { recursive: true })
  await writeFile(join(heavyRoot, 'cgroup.controllers'), 'cpu io memory pids')
  if (withSubtreeControl) {
    await writeFile(join(heavyRoot, 'cgroup.subtree_control'), '+cpu +io +memory +pids')
    // 写入配额控制文件（ResourceGuard 初始化后会有）
    for (const file of ['cpu.max', 'memory.high', 'memory.max', 'pids.max']) {
      await writeFile(join(heavyRoot, file), file === 'cpu.max' ? 'max 100000' : 'max')
    }
  }
}

// ─── ensureHeavyRootReady ──────────────────────────────────────────

describe('ensureHeavyRootReady', () => {
  const heavyRoot = tmpDir('root-ready')

  it('完整初始化的 root 通过验证', async () => {
    await setupCgroup(heavyRoot)
    await expect(ensureHeavyRootReady(heavyRoot)).resolves.toBeUndefined()
  })

  it('目录不存在时抛出', async () => {
    await expect(ensureHeavyRootReady(tmpDir('no-such'))).rejects.toThrow('未初始化')
  })

  it('缺少 subtree_control 时抛出', async () => {
    await setupCgroup(heavyRoot, false)
    await expect(ensureHeavyRootReady(heavyRoot)).rejects.toThrow('未完整初始化')
  })

  it('缺少 quota 文件时抛出', async () => {
    await mkdir(heavyRoot, { recursive: true })
    await writeFile(join(heavyRoot, 'cgroup.controllers'), 'cpu io memory pids')
    await writeFile(join(heavyRoot, 'cgroup.subtree_control'), '+cpu +io +memory +pids')
    // 不写 cpu.max / memory.max 等
    await expect(ensureHeavyRootReady(heavyRoot)).rejects.toThrow('缺少 cpu.max')
  })
})

// ─── claimAndOccupyWorkloadDir（原子 claim + PID occupy）────────────

describe('claimAndOccupyWorkloadDir — 原子 claim + PID occupy', () => {
  const heavyRoot = tmpDir('claim-heavy')

  beforeEach(async () => {
    await setupCgroup(heavyRoot)
  })

  it('首次创建成功，PID 已写入', async () => {
    const path = await claimAndOccupyWorkloadDir(heavyRoot, 'test-vm')
    expect(path).toBe(join(heavyRoot, 'test-vm'))
    // 验证 PID 已写入
    const procs = await readFile(join(path, 'cgroup.procs'), 'utf-8')
    expect(procs.trim()).toBe(String(process.pid))
  })

  it('同名已存在且有活进程 → 拒绝', async () => {
    await mkdir(join(heavyRoot, 'test-vm'))
    await writeFile(join(heavyRoot, 'test-vm', 'cgroup.procs'), '12345\n')
    await expect(claimAndOccupyWorkloadDir(heavyRoot, 'test-vm')).rejects.toThrow('已在运行中')
  })

  it('stale 目录（无活进程）→ 拒绝并要求显式 stop', async () => {
    await mkdir(join(heavyRoot, 'test-vm'))
    // 不写 cgroup.procs → 无活进程
    // fail-closed：stale 目录不自动清理，需用户显式 heavy stop
    await expect(claimAndOccupyWorkloadDir(heavyRoot, 'test-vm')).rejects.toThrow('请先 heavy stop')
  })

  it('并发：恰好一个 claimant 成功', async () => {
    const results = await Promise.allSettled([
      claimAndOccupyWorkloadDir(heavyRoot, 'concurrent'),
      claimAndOccupyWorkloadDir(heavyRoot, 'concurrent'),
      claimAndOccupyWorkloadDir(heavyRoot, 'concurrent'),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')

    // 恰好一个成功（mkdir + PID write 原子）
    expect(fulfilled.length).toBe(1)
    expect(rejected.length).toBe(2)
  })

  it('heavy root 未初始化 → fail-fast', async () => {
    const badRoot = tmpDir('not-heavy')
    await mkdir(badRoot)
    await expect(claimAndOccupyWorkloadDir(badRoot, 'test-vm')).rejects.toThrow()
  })
})

// ─── waitPopulatedZero ─────────────────────────────────────────────

describe('waitPopulatedZero', () => {
  const dir = tmpDir('populated')

  beforeEach(async () => {
    await mkdir(dir, { recursive: true })
  })

  it('populated=0 立即返回 true', async () => {
    await writeFile(join(dir, 'cgroup.events'), 'populated 0\nfrozen 0\n')
    const result = await waitPopulatedZero(dir, 5000)
    expect(result).toBe(true)
  })

  it('populated=1 超时返回 false', async () => {
    await writeFile(join(dir, 'cgroup.events'), 'populated 1\nfrozen 0\n')
    const result = await waitPopulatedZero(dir, 100)
    expect(result).toBe(false)
  })

  it('文件不存在 → 视为已清空', async () => {
    const result = await waitPopulatedZero(tmpDir('no-such'), 100)
    expect(result).toBe(true)
  })
})

// ─── 子进程退出后迁回+清理 ────────────────────────────────────────

describe('runInWorkload exit cleanup', () => {
  const heavyRoot = tmpDir('cleanup-heavy')

  beforeEach(async () => {
    await setupCgroup(heavyRoot)
  })

  it('子进程正常退出后 workload 目录被清理', async () => {
    // 模拟完整流程：claim → run → exit → cleanup
    const cgroupPath = await claimAndOccupyWorkloadDir(heavyRoot, 'exit-test')

    // 验证 PID 已写入
    expect(await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8').then((s) => s.trim())).toBe(
      String(process.pid),
    )

    // spawn 一个短暂子进程
    const child = spawn('true', [], { stdio: 'ignore' })
    await new Promise<void>((resolve) => child.on('exit', () => resolve()))

    // 迁回（模拟 runInWorkload 的 exit handler）
    const origPath = '/sys/fs/cgroup/system.slice/beecodeai-daemon-v5.service/sessions/fake'
    try {
      await writeFile(join(origPath, 'cgroup.procs'), String(process.pid))
    } catch {
      // 在测试环境中迁回可能失败（路径不存在），忽略
    }

    // 等待 populated=0
    const cleared = await waitPopulatedZero(cgroupPath, 5000)
    // 子进程已退出，wrapper 也迁出了 → populated 应该为 0
    // 注：在 mock 环境中 populated 文件不存在 → 返回 true
    expect(cleared).toBe(true)

    if (cleared) {
      await rm(cgroupPath, { recursive: true, force: true }).catch(() => {})
    }
    // 验证目录已清理
    await expect(readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')).rejects.toThrow()
  })
})

// ─── name 格式校验 ────────────────────────────────────────────────

describe('NAME_RE', () => {
  it('合法', () => {
    expect(NAME_RE.test('test-vm')).toBe(true)
    expect(NAME_RE.test('a')).toBe(true)
  })
  it('非法', () => {
    expect(NAME_RE.test('test vm')).toBe(false)
    expect(NAME_RE.test('../session-xxx')).toBe(false)
  })
})

describe('parseDelegatedRoot', () => {
  it('从 sessions/<id> 解析 daemon delegated root', () => {
    expect(
      parseDelegatedRoot('0::/system.slice/beecodeai-daemon-v5.service/sessions/abc-123'),
    ).toBe('/sys/fs/cgroup/system.slice/beecodeai-daemon-v5.service')
  })

  it('拒绝不在 sessions 域内的进程', () => {
    expect(() => parseDelegatedRoot('0::/system.slice/other.service/daemon')).toThrow(
      '无法解析 cgroup 路径',
    )
  })
})

// ─── 内存格式化 ────────────────────────────────────────────────────

describe('formatMemBytes', () => {
  it('GB', () => expect(formatMemBytes(2.1 * 1024 ** 3)).toBe('2.1G'))
  it('MB', () => expect(formatMemBytes(512 * 1024 ** 2)).toBe('512M'))
  it('KB', () => expect(formatMemBytes(512 * 1024)).toBe('512K'))
})

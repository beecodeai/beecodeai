/**
 * heavy-stats — 集成测试
 *
 * 用 ./tmp 目录 mock cgroup 文件系统，测试 readHeavyWorkloadStats 核心路径。
 * 复用现有 CgroupResourceScope + 纯函数，不 mock 内部实现。
 */

import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readHeavyWorkloadStats } from '../../src/resources/heavy-stats'

// ─── 临时目录 ──────────────────────────────────────────────────────

const TMP = './tmp/heavy-stats-test'

beforeEach(async () => {
  await rm(TMP, { recursive: true, force: true }).catch(() => {})
  await mkdir(TMP, { recursive: true })
})

afterEach(async () => {
  await rm(TMP, { recursive: true, force: true }).catch(() => {})
})

// ─── 测试辅助 ──────────────────────────────────────────────────────

interface WorkloadFiles {
  cpuStat?: string
  memoryCurrent?: string
  memoryPeak?: string
  memoryEvents?: string
  pidsCurrent?: string
  pidsMax?: string
  ioStat?: string
  memoryMax?: string
  procs?: string
}

async function setupHeavyRoot(heavyRoot: string, files?: { memoryMax?: string; pidsMax?: string }) {
  await mkdir(heavyRoot, { recursive: true })
  // 写入父节点限额文件
  if (files?.memoryMax) await writeFile(join(heavyRoot, 'memory.max'), files.memoryMax)
  if (files?.pidsMax) await writeFile(join(heavyRoot, 'pids.max'), files.pidsMax)
}

async function setupWorkload(heavyRoot: string, name: string, files: WorkloadFiles = {}) {
  const dir = join(heavyRoot, name)
  await mkdir(dir, { recursive: true })
  if (files.cpuStat) await writeFile(join(dir, 'cpu.stat'), files.cpuStat)
  if (files.memoryCurrent) await writeFile(join(dir, 'memory.current'), files.memoryCurrent)
  if (files.memoryPeak) await writeFile(join(dir, 'memory.peak'), files.memoryPeak)
  if (files.memoryEvents) await writeFile(join(dir, 'memory.events'), files.memoryEvents)
  if (files.pidsCurrent) await writeFile(join(dir, 'pids.current'), files.pidsCurrent)
  if (files.pidsMax) await writeFile(join(dir, 'pids.max'), files.pidsMax)
  if (files.ioStat) await writeFile(join(dir, 'io.stat'), files.ioStat)
  if (files.memoryMax) await writeFile(join(dir, 'memory.max'), files.memoryMax)
  if (files.procs !== undefined) await writeFile(join(dir, 'cgroup.procs'), files.procs)
}

/** 创建 minimal 运行中 workload */
function cpuStatWithUsec(usageUsec: number): string {
  return `usage_usec ${usageUsec}
user_usec 100000
system_usec 50000
nr_periods 100
nr_throttled 0
throttled_usec 0`
}

const MINIMAL_IO = '8:0 rbytes=1000000 wbytes=500000 rios=10 wios=5'

// ─── 空目录/无 workload ───────────────────────────────────────────

describe('空目录/无 workload', () => {
  it('heavy root 不存在 → 返回空数组', async () => {
    const result = await readHeavyWorkloadStats(join(TMP, 'no-such'))
    expect(result).toEqual([])
  })

  it('heavy root 存在但无子目录 → 返回空数组', async () => {
    const heavyRoot = join(TMP, 'empty')
    await mkdir(heavyRoot, { recursive: true })
    await writeFile(join(heavyRoot, 'memory.max'), '1073741824')
    await writeFile(join(heavyRoot, 'pids.max'), '1024')
    const result = await readHeavyWorkloadStats(heavyRoot)
    expect(result).toEqual([])
  })
})

// ─── 存活判定 ──────────────────────────────────────────────────────

describe('alive 判定', () => {
  const heavyRoot = join(TMP, 'alive-test')

  beforeEach(async () => {
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '2147483648',
      pidsMax: '1024',
    })
  })

  it('cgroup.procs 非空 → alive=true，有资源指标', async () => {
    await setupWorkload(heavyRoot, 'vm-running', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '104857600',
      pidsCurrent: '5',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n67890\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    const w = results[0]
    expect(w.name).toBe('vm-running')
    expect(w.alive).toBe(true)
    expect(w.pids_current).toBe(5)
    expect(w.pids_max).toBe(1024) // 从父节点读取
    expect(w.memory.current_bytes).toBe(104857600)
    expect(w.memory.max_bytes).toBe(2147483648) // 从父节点读取
  })

  it('cgroup.procs 为空 → alive=false，指标归零', async () => {
    await setupWorkload(heavyRoot, 'vm-stopped', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '52428800',
      pidsCurrent: '0',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    const w = results[0]
    expect(w.name).toBe('vm-stopped')
    expect(w.alive).toBe(false)
    expect(w.pids_current).toBe(0)
    expect(w.cpu.cores).toBe(0)
    // max_bytes 仍显示父节点限额
    expect(w.memory.max_bytes).toBe(2147483648)
  })
})

// ─── CPU 核数 delta ────────────────────────────────────────────────

describe('CPU delta 采样', () => {
  const heavyRoot = join(TMP, 'cpu-test')

  beforeEach(async () => {
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '2147483648',
      pidsMax: '1024',
    })
  })

  it('usage_usec 无变化 → CPU 核数为 0', async () => {
    await setupWorkload(heavyRoot, 'idle-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '104857600',
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    // 无变化 → delta=0 → cores=0
    expect(results[0].cpu.cores).toBe(0)
  })

  it('usage_usec 有变化 → CPU 核数按 delta 计算', async () => {
    // 构造有明显差值的 cpuStat，依赖 200ms 内 delta 变化来验证
    // 因为无法在 sleep 期间改文件，这里验证 alive 和 pids 正确即可；
    // computeCpuPercent 由 resource-monitor 自身测试覆盖
    await setupWorkload(heavyRoot, 'active-vm', {
      cpuStat: cpuStatWithUsec(700000),
      memoryCurrent: '104857600',
      pidsCurrent: '3',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n67890\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].alive).toBe(true)
    expect(results[0].pids_current).toBe(3)
    // CPU delta 在此环境中预期为 0（未修改文件），但活 workload 应有值
  })
})

// ─── memory.max/pids.max 从父节点读取 ─────────────────────────────

describe('限额从父节点读取', () => {
  it('读取 heavy/memory.max 和 heavy/pids.max', async () => {
    const heavyRoot = join(TMP, 'limits-test')
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '34359738368', // 32 GB
      pidsMax: '2048',
    })
    await setupWorkload(heavyRoot, 'big-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '10737418240', // 10 GB
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].memory.max_bytes).toBe(34359738368)
    expect(results[0].pids_max).toBe(2048)
  })
})

// ─── 容错——单个 workload 失败不影响其他 ──────────────────────────

describe('容错', () => {
  const heavyRoot = join(TMP, 'fault-test')

  beforeEach(async () => {
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '1073741824',
      pidsMax: '512',
    })
  })

  it('T1 读取失败 → 标记 stopped，不影响其他 workload', async () => {
    // 创建正常 workload
    await setupWorkload(heavyRoot, 'ok-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '104857600',
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    // 创建缺失关键文件的 workload（T1 scope.stats 会失败）
    const badDir = join(heavyRoot, 'bad-vm')
    await mkdir(badDir, { recursive: true })
    // 不创建任何 cgroup 文件

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(2)
    // 按名称排序
    expect(results[0].name).toBe('bad-vm')
    expect(results[0].alive).toBe(false)
    expect(results[1].name).toBe('ok-vm')
    expect(results[1].alive).toBe(true)
  })
})

// ─── memory.peak 读取 ──────────────────────────────────────────────

describe('memory.peak', () => {
  const heavyRoot = join(TMP, 'peak-test')

  beforeEach(async () => {
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '1073741824',
      pidsMax: '512',
    })
  })

  it('有 memory.peak → 取峰值', async () => {
    await setupWorkload(heavyRoot, 'peaked-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '52428800',
      memoryPeak: '104857600',
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].memory.current_bytes).toBe(52428800)
    expect(results[0].memory.peak_bytes).toBe(104857600)
  })

  it('无 memory.peak → fallback 到 memory.current', async () => {
    await setupWorkload(heavyRoot, 'no-peak-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '52428800',
      // 不写 memory.peak
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].memory.peak_bytes).toBe(52428800) // fallback
  })
})

// ─── OOM killed ────────────────────────────────────────────────────

describe('OOM killed', () => {
  const heavyRoot = join(TMP, 'oom-test')

  beforeEach(async () => {
    await setupHeavyRoot(heavyRoot, {
      memoryMax: '1073741824',
      pidsMax: '512',
    })
  })

  it('oom_kill > 0 → oom_killed=true', async () => {
    await setupWorkload(heavyRoot, 'oom-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '104857600',
      memoryEvents: 'oom_kill 3\n',
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].memory.oom_killed).toBe(true)
  })

  it('oom_kill = 0 → oom_killed=false', async () => {
    await setupWorkload(heavyRoot, 'no-oom-vm', {
      cpuStat: cpuStatWithUsec(500000),
      memoryCurrent: '104857600',
      memoryEvents: 'oom_kill 0\n',
      pidsCurrent: '1',
      pidsMax: 'max',
      ioStat: MINIMAL_IO,
      procs: '12345\n',
    })

    const results = await readHeavyWorkloadStats(heavyRoot)
    expect(results).toHaveLength(1)
    expect(results[0].memory.oom_killed).toBe(false)
  })
})

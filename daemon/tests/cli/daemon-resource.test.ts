/**
 * CLI daemon resource 命令测试
 *
 * 验证 daemon resource 子命令的注册、参数映射、列定义一致性和 humanize 输出。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockDaemonApiCall } = vi.hoisted(() => ({
  mockDaemonApiCall: vi.fn().mockResolvedValue({
    isolation: 'cgroup',
    fallbackReason: null,
    guard: {
      psi: { memory: 'ok', io: 'ok' },
      limits: { cpuCores: 80, memoryHighBytes: 30064771072, memory_maxBytes: 34359738368 },
    },
    activeSessionCount: 0,
    sessions: [],
    heavyWorkloads: [],
  }),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    daemonApiCall: mockDaemonApiCall,
  }
})

import { Command } from 'commander'
import { registerDaemonCommands } from '../../src/cli/commands/daemon.js'
import {
  HEAVY_WORKLOAD_COLUMNS,
  humanizeDaemonResource,
  SESSION_RESOURCE_COLUMNS,
} from '../../src/cli/commands/daemon-resource.js'
import { daemonApiCall } from '../../src/cli/shared.js'

// ── helper: 构建 DaemonResourceOut fixture ──────────────────────────────────

function makeResourceFixture(overrides?: Partial<Record<string, unknown>>) {
  return {
    isolation: 'cgroup' as const,
    fallbackReason: null,
    guard: {
      psi: { memory: 'ok' as const, io: 'ok' as const },
      limits: { cpuCores: 80, memoryHighBytes: 30064771072, memory_maxBytes: 34359738368 },
    },
    disk: {
      status: 'warning' as const,
      path: '/data/tasks',
      totalBytes: 100 * 1024 ** 3,
      availableBytes: 15 * 1024 ** 3,
      usedBytes: 85 * 1024 ** 3,
      usedPercent: 85,
      warningPercent: 80,
      blockPercent: 95,
    },
    btrfs: {
      health: {
        status: 'warning' as const,
        path: '/data/tasks',
        metadataRunway: {
          chunks: 7.5,
          currentChunks: 5.5,
          expandableChunks: 2,
          chunkSizeBytes: 1024 ** 3,
          warningChunks: 8,
          criticalChunks: 4,
        },
      },
      subvolumes: {
        status: 'ok' as const,
        total: 168,
        task: 140,
        nested: 3,
        expiredClosed: 2,
      },
    },
    thermal: { sensors: [] },
    activeSessionCount: 1,
    sessions: [
      {
        sessionId: 'sess-abc123-xxxx',
        taskId: 'task-1',
        agentId: 'dsv4pro',
        runtimeType: 'claude',
        taskTitle: '测试任务',
        agentDisplayName: 'dsv4pro',
        isolation: 'cgroup' as const,
        cpu: { cores: 1.2, quotaCores: 6.4, throttleRatio: 0.01 },
        memory: {
          currentBytes: 268435456,
          peakBytes: 1610612736,
          maxBytes: 8589934592,
          oomKilled: false,
        },
        io: { readBps: 2048, writeBps: 51200 },
        pids: { current: 12, max: 256 },
        breaker: { state: 'normal' as const, dimension: null, since: null },
        activity: {
          status: 'turn-running',
          runtimeOutputAgeMs: 2000,
          turnAgeMs: 5000,
          idleDeadlineMs: null,
        },
      },
      {
        sessionId: 'sess-def456-yyyy',
        taskId: 'task-2',
        agentId: 'gpterra',
        runtimeType: 'codex',
        taskTitle: null,
        agentDisplayName: null,
        isolation: 'noop' as const,
        cpu: { cores: 0.5, quotaCores: 2.0, throttleRatio: 0 },
        memory: {
          currentBytes: 134217728,
          peakBytes: 536870912,
          maxBytes: 4294967296,
          oomKilled: true,
        },
        io: { readBps: 512, writeBps: 1024 },
        pids: { current: 5, max: 256 },
        breaker: { state: 'interrupted' as const, dimension: 'memory', since: 1700000000000 },
        activity: {
          status: 'idle',
          runtimeOutputAgeMs: 10000,
          turnAgeMs: 20000,
          idleDeadlineMs: 1700003600000,
        },
      },
    ],
    heavyWorkloads: [
      {
        name: 'builder',
        alive: true,
        pidsCurrent: 1,
        pidsMax: 256,
        memory: {
          currentBytes: 536870912,
          peakBytes: 1073741824,
          maxBytes: 2147483648,
          oomKilled: false,
        },
        cpu: { cores: 2.0, throttleRatio: 0 },
        io: { readBps: 1024, writeBps: 2048 },
      },
    ],
    ...overrides,
  }
}

// ── 命令注册 ─────────────────────────────────────────────────────────────────

describe('daemon resource 命令注册', () => {
  let program: Command

  beforeEach(() => {
    program = new Command()
    program.option('--json', 'JSON 输出')
    registerDaemonCommands(program)
    vi.mocked(daemonApiCall).mockReset()
    vi.mocked(daemonApiCall).mockResolvedValue(makeResourceFixture())
  })

  it('注册 daemon resource 子命令', () => {
    const daemonCmd = program.commands.find((c) => c.name() === 'daemon')!
    expect(daemonCmd).toBeDefined()

    const resourceCmd = daemonCmd.commands.find((c) => c.name() === 'resource')
    expect(resourceCmd).toBeDefined()
    expect(resourceCmd?.description()).toContain('资源')
  })

  it('daemon resource 显式请求 BTRFS 实时信息', async () => {
    const daemonCmd = program.commands.find((c) => c.name() === 'daemon')!
    const resourceCmd = daemonCmd.commands.find((c) => c.name() === 'resource')!
    await resourceCmd?.parseAsync(['node', 'test'])

    expect(mockDaemonApiCall).toHaveBeenCalledWith('daemon/runtime/resource', {
      includeBtrfs: true,
    })
  })
})

// ── 列定义 ───────────────────────────────────────────────────────────────────

describe('SESSION_RESOURCE_COLUMNS 列定义', () => {
  it('包含所有展示字段（含隔离列）', () => {
    const keys = SESSION_RESOURCE_COLUMNS.map((c) => c.key)
    expect(keys).toEqual([
      'sessionId',
      'agent',
      'task',
      'isolation',
      'cpu',
      'memory',
      'io',
      'pids',
      'breaker',
      'activity',
    ])
  })

  it('每个列都有 header', () => {
    for (const col of SESSION_RESOURCE_COLUMNS) {
      expect(col.header.length).toBeGreaterThan(0)
    }
  })
})

describe('HEAVY_WORKLOAD_COLUMNS 列定义', () => {
  it('包含所有展示字段', () => {
    const keys = HEAVY_WORKLOAD_COLUMNS.map((c) => c.key)
    expect(keys).toEqual(['name', 'alive', 'memory', 'cpu', 'io', 'pids'])
  })

  it('每个列都有 header', () => {
    for (const col of HEAVY_WORKLOAD_COLUMNS) {
      expect(col.header.length).toBeGreaterThan(0)
    }
  })
})

// ── humanize 输出回归 ───────────────────────────────────────────────────────

describe('humanizeDaemonResource 输出', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
  })

  it('全局概览显示磁盘状态和容量', () => {
    humanizeDaemonResource(makeResourceFixture())
    const calls = consoleLogSpy.mock.calls.map((c) => c.join(' '))
    expect(calls.some((line) => line.includes('磁盘: warning 85%'))).toBe(true)
    expect(calls.some((line) => line.includes('15.0G 可用'))).toBe(true)
  })

  it('全局概览包含隔离模式和 PSI', () => {
    humanizeDaemonResource(makeResourceFixture())
    const calls = consoleLogSpy.mock.calls.map((c) => c.join(' '))
    expect(calls.some((l) => l.includes('隔离模式: cgroup'))).toBe(true)
    expect(calls.some((l) => l.includes('PSI 健康: memory=ok, io=ok'))).toBe(true)
  })

  it('全局概览显示 BTRFS metadata runway 和子卷统计', () => {
    const fixture = makeResourceFixture()
    humanizeDaemonResource({
      ...fixture,
      btrfs: {
        ...fixture.btrfs,
        health: {
          ...fixture.btrfs.health,
          metadataRunway: {
            ...fixture.btrfs.health.metadataRunway,
            chunks: 7.567,
            currentChunks: 5.567,
          },
        },
      },
    })
    const output = consoleLogSpy.mock.calls.flat().join('\n')
    expect(output).toContain('BTRFS 元数据: warning 7.6 chunks (当前 5.6 + 可扩 2)')
    expect(output).toContain('BTRFS 子卷: 总计 168, Task 树 140, 嵌套 3, 过期残留 2')
  })

  it('BTRFS 不可读取时输出 unavailable 而不抛错', () => {
    const fixture = makeResourceFixture()
    humanizeDaemonResource({
      ...fixture,
      btrfs: {
        health: { status: 'unavailable', path: '/data/tasks', error: 'timeout' },
        subvolumes: { status: 'unavailable', error: 'permission denied' },
      },
    })
    const output = consoleLogSpy.mock.calls.flat().join('\n')
    expect(output).toContain('BTRFS 元数据: unavailable (timeout)')
    expect(output).toContain('BTRFS 子卷: unavailable (permission denied)')
  })

  it('活跃 Session=0 时显示 (无)', () => {
    humanizeDaemonResource(
      makeResourceFixture({ activeSessionCount: 0, sessions: [], heavyWorkloads: [] }),
    )
    const calls = consoleLogSpy.mock.calls.map((c) => c.join(' '))
    expect(calls.some((l) => l.includes('Session 资源: (无)'))).toBe(true)
  })

  it('per-session 显示隔离状态（cgroup 和 noop）', () => {
    humanizeDaemonResource(makeResourceFixture())
    // formatTable 内部会调用 console.log 逐行输出表格
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    expect(allOutput).toContain('cgroup')
    expect(allOutput).toContain('noop')
  })

  it('per-session 内存列使用 maxBytes 而非 peakBytes', () => {
    humanizeDaemonResource(makeResourceFixture())
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    // maxBytes=8589934592 ≈ 8.0G; peakBytes=1610612736 ≈ 1.5G
    // 正确: "256M/8.0G"  错误: "256M/1.5G"
    expect(allOutput).toContain('256M/8.0G')
    expect(allOutput).not.toContain('256M/1.5G')
  })

  it('per-session CPU 配额保留一位小数', () => {
    humanizeDaemonResource(makeResourceFixture())
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    // quotaCores=6.4 → 应显示 6.4 而非 6（toFixed(0) 的 bug）
    expect(allOutput).toContain('6.4')
  })

  it('OOM killed 会话显示 OOM 标记', () => {
    humanizeDaemonResource(makeResourceFixture())
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    // 第二个 session oomKilled=true
    expect(allOutput).toContain('OOM')
  })

  it('熔断 interrupted 状态显示 dimension', () => {
    humanizeDaemonResource(makeResourceFixture())
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    expect(allOutput).toContain('⚠ memory')
  })

  it('heavy workloads 表包含存活状态', () => {
    humanizeDaemonResource(makeResourceFixture())
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    expect(allOutput).toContain('builder')
    expect(allOutput).toContain('是')
  })

  it('无 heavy workloads 时不打印表头', () => {
    humanizeDaemonResource(makeResourceFixture({ heavyWorkloads: [] }))
    const allOutput = consoleLogSpy.mock.calls.flat().join('\n')
    expect(allOutput).not.toContain('Heavy Workloads')
  })
})

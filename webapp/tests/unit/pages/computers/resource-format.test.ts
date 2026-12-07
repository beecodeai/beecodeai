/**
 * 系统资源页纯展示逻辑单测
 *
 * 测试意图：deriveHealth 的分档优先级、sortSessions 的排序规则、
 * 格式化函数的边界。这些是纯函数逻辑（非 UI），需覆盖。
 */

import { describe, expect, it } from 'vitest'
import type {
  DaemonResource,
  DaemonResourceSession,
  ThermalSensor,
} from '@/lib/schemas/computer-capabilities'
import {
  cpuLimitText,
  deriveHealth,
  filesystemView,
  formatAgo,
  formatCores,
  formatDuration,
  formatTemperature,
  isolationLabel,
  memoryLimitText,
  psiLabel,
  representativeThermalSensor,
  sortSessions,
  taskCleanupView,
  usageTextColor,
} from '@/pages/computers/resource-format'
import { formatBps, formatBytes } from '@/utils/format-bytes'

describe('taskCleanupView', () => {
  const base = {
    pendingCount: 0,
    oldestPendingAgeMs: null,
    lastRunAt: 1,
    lastSuccessAt: null,
    reasonCode: null,
    reasonMessage: null,
  }

  it('正常态显示上次扫描时间', () => {
    const now = 1_000_000_000
    expect(
      taskCleanupView({ ...base, status: 'ok', lastRunAt: now - 2 * 60 * 60 * 1000 }, now),
    ).toEqual({ value: '正常 · 上次扫描 2 小时前', reason: null, warning: false })
  })

  it('首扫前显示等待首次扫描且不标红', () => {
    expect(
      taskCleanupView(
        { ...base, status: 'unavailable', lastRunAt: null, reasonMessage: '清理扫描尚未运行' },
        1000,
      ),
    ).toEqual({ value: '等待首次扫描', reason: null, warning: false })
  })

  it('blocked 显示待清理数、滞留时长与原因', () => {
    const view = taskCleanupView(
      {
        ...base,
        status: 'blocked',
        pendingCount: 1,
        oldestPendingAgeMs: 6 * 24 * 60 * 60 * 1000,
        reasonCode: 'permission-denied',
        reasonMessage: '删除失败：目录内有 root 属主残留（权限不足）',
      },
      0,
    )
    expect(view).toEqual({
      value: '1 个待清理 · 已滞留 6 天',
      reason: '删除失败：目录内有 root 属主残留（权限不足）',
      warning: true,
    })
  })

  it('unavailable 显示原因且不显示第二行', () => {
    expect(
      taskCleanupView(
        {
          ...base,
          status: 'unavailable',
          reasonCode: 'server-unreachable',
          reasonMessage: '无法连接服务端确认待清理任务',
        },
        0,
      ),
    ).toEqual({ value: '状态不可用 · 无法连接服务端确认待清理任务', reason: null, warning: true })
  })
})

describe('formatDuration', () => {
  it('分钟 / 小时 / 天', () => {
    expect(formatDuration(30 * 1000)).toBe('1 分钟')
    expect(formatDuration(45 * 60 * 1000)).toBe('45 分钟')
    expect(formatDuration(3 * 60 * 60 * 1000)).toBe('3 小时')
    expect(formatDuration(6 * 24 * 60 * 60 * 1000)).toBe('6 天')
  })
})

function thermalSensor(over: Partial<ThermalSensor>): ThermalSensor {
  return {
    id: 'cpu',
    category: 'cpu',
    source: 'hwmon',
    driver: 'coretemp',
    label: 'Core 0',
    inputMillicelsius: 50000,
    warningMillicelsius: 90000,
    criticalMillicelsius: 95000,
    status: 'normal',
    hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
    error: null,
    ...over,
  }
}

describe('representativeThermalSensor', () => {
  it('CPU 优先取整包（Package id）而不是更热的单核', () => {
    const sensors = [
      thermalSensor({ id: 'pkg', label: 'Package id 0', inputMillicelsius: 60000 }),
      thermalSensor({ id: 'core', label: 'Core 0', inputMillicelsius: 88000 }),
    ]
    expect(representativeThermalSensor(sensors, 'cpu')?.id).toBe('pkg')
  })

  it('无整包时取最高读数的同类传感器', () => {
    const sensors = [
      thermalSensor({ id: 'a', category: 'nvme', label: 'Composite', inputMillicelsius: 40000 }),
      thermalSensor({ id: 'b', category: 'nvme', label: 'Sensor 1', inputMillicelsius: 70000 }),
    ]
    expect(representativeThermalSensor(sensors, 'nvme')?.id).toBe('b')
  })
})

describe('filesystemView', () => {
  const runway = {
    chunks: 7.567,
    currentChunks: 5.567,
    expandableChunks: 2,
    chunkSizeBytes: 1024 ** 3,
    warningChunks: 8,
    criticalChunks: 4,
  }

  it('measured：文件系统显示 Btrfs，元数据行带余量', () => {
    expect(
      filesystemView({ status: 'warning', path: '/data/tasks', metadataRunway: runway }),
    ).toEqual({
      filesystem: 'Btrfs',
      metadata: '偏低 · 7.6 块 · 当前 5.6 + 可扩 2',
      metadataLevel: 'warning',
    })
  })

  it('not_btrfs：显示真实类型；类型缺失显示「—」', () => {
    expect(
      filesystemView({ status: 'not_btrfs', path: '/data/tasks', filesystemType: 'ext4' }),
    ).toEqual({ filesystem: 'ext4', metadata: null, metadataLevel: null })
    expect(filesystemView({ status: 'not_btrfs', path: '/data/tasks' })).toEqual({
      filesystem: '—',
      metadata: null,
      metadataLevel: null,
    })
  })

  it('unavailable：文件系统行透出错误原因，不显示元数据行', () => {
    expect(
      filesystemView({ status: 'unavailable', path: '/data/tasks', error: 'timeout' }),
    ).toEqual({ filesystem: '不可读取 · timeout', metadata: null, metadataLevel: null })
  })
})

describe('isolationLabel', () => {
  it('cgroup 显示已启用，noop 显示人话原因', () => {
    expect(isolationLabel('cgroup', null)).toBe('cgroup（已启用）')
    expect(isolationLabel('noop', 'not-delegated')).toBe('noop（系统未授权资源隔离）')
    expect(isolationLabel('noop', null)).toBe('noop（未启用）')
  })
})

describe('限额行展示', () => {
  const GB = 1024 ** 3
  const limits = { cpuCores: 12.8, memoryHighBytes: 1, memoryMaxBytes: 43.7 * GB }
  const guard = { psi: { memory: 'ok' as const, io: 'ok' as const }, limits }
  const systemCpu = { cores: 16, usedPercent: 20 }
  const systemMemory = { totalBytes: 54.6 * GB, availableBytes: 36 * GB, usedPercent: 34 }

  it('cgroup：内存当前值与限额同单位时省略单位', () => {
    expect(cpuLimitText(makeResource({ systemCpu, guard }))).toBe(
      '3.2 / 限额 12.8 核（系统 16 核）',
    )
    expect(memoryLimitText(makeResource({ systemCpu, systemMemory, guard }))).toBe(
      '18.6 / 限额 43.7 GiB（系统 54.6 GiB）',
    )
  })

  it('noop：不显示限额段', () => {
    expect(cpuLimitText(makeResource({ systemCpu, isolation: 'noop', guard }))).toBe(
      '3.2 核 · 系统 16 核',
    )
    expect(
      memoryLimitText(makeResource({ systemCpu, systemMemory, isolation: 'noop', guard })),
    ).toBe('18.6 GiB · 系统 54.6 GiB')
  })

  it('字段缺失显示「—」', () => {
    expect(cpuLimitText(makeResource({ guard }))).toBe('— / 限额 12.8 核（系统 — 核）')
    expect(memoryLimitText(makeResource({ guard }))).toBe('— / 限额 43.7 GiB（系统 —）')
  })
})

function makeSession(over: Partial<DaemonResourceSession> = {}): DaemonResourceSession {
  return {
    sessionId: 's1',
    taskId: 't1',
    agentId: 'a1',
    runtimeType: 'claude',
    taskTitle: 'T',
    agentDisplayName: 'A',
    isolation: 'cgroup',
    cpu: { cores: 1, quotaCores: 5.6, throttleRatio: 0 },
    memory: { currentBytes: 100, peakBytes: 100, maxBytes: 1000, oomKilled: false },
    io: { readBps: 0, writeBps: 0 },
    pids: { current: 10, max: 512 },
    breaker: { state: 'normal', dimension: null, since: null },
    ...over,
  }
}

function makeResource(over: Partial<DaemonResource> = {}): DaemonResource {
  return {
    isolation: 'cgroup',
    fallbackReason: null,
    guard: {
      psi: { memory: 'ok', io: 'ok' },
      limits: { cpuCores: 11, memoryHighBytes: 1, memoryMaxBytes: 2 },
    },
    disk: {
      status: 'ok',
      path: '/data/tasks',
      totalBytes: 100,
      availableBytes: 80,
      usedBytes: 20,
      warningPercent: 80,
      blockPercent: 95,
      usedPercent: 20,
    },
    btrfs: {
      health: {
        status: 'ok',
        path: '/data/tasks',
        metadataRunway: {
          chunks: 26,
          currentChunks: 16,
          expandableChunks: 10,
          chunkSizeBytes: 1024 ** 3,
          warningChunks: 8,
          criticalChunks: 4,
        },
      },
    },
    thermal: { sensors: [] },
    activeSessionCount: 0,
    sessions: [],
    ...over,
  }
}

describe('deriveHealth', () => {
  it('全局 noop 且磁盘/内存正常 → ok，不视为系统异常', () => {
    const h = deriveHealth(makeResource({ isolation: 'noop', fallbackReason: 'not-delegated' }))
    expect(h.level).toBe('ok')
  })

  it('整机内存 ≥95% → critical + host-memory-high', () => {
    const h = deriveHealth(
      makeResource({
        systemMemory: { totalBytes: 100, availableBytes: 5, usedPercent: 95 },
      }),
    )
    expect(h.level).toBe('critical')
    expect(h.issueKeys).toContain('host-memory-high')
  })

  it('整机内存 90–95% → busy + host-memory-tight', () => {
    const h = deriveHealth(
      makeResource({
        systemMemory: { totalBytes: 100, availableBytes: 8, usedPercent: 92 },
      }),
    )
    expect(h.level).toBe('busy')
    expect(h.issueKeys).toContain('host-memory-tight')
  })

  it('noop 平台但整机内存过高 → 仍报 critical', () => {
    const h = deriveHealth(
      makeResource({
        isolation: 'noop',
        fallbackReason: 'non-linux',
        systemMemory: { totalBytes: 100, availableBytes: 2, usedPercent: 98 },
      }),
    )
    expect(h.level).toBe('critical')
    expect(h.issueKeys).toContain('host-memory-high')
  })

  it('有会话被压制 → critical', () => {
    const h = deriveHealth(
      makeResource({
        activeSessionCount: 1,
        sessions: [makeSession({ breaker: { state: 'interrupted', dimension: 'cpu', since: 1 } })],
      }),
    )
    expect(h.level).toBe('critical')
    expect(h.text).toContain('压制')
  })

  it('内存 PSI critical → critical（即使无会话被压制）', () => {
    const h = deriveHealth(
      makeResource({
        guard: { psi: { memory: 'critical', io: 'ok' }, limits: makeResource().guard.limits },
      }),
    )
    expect(h.level).toBe('critical')
    expect(h.text).toContain('内存高压')
  })

  it('PSI warning → busy', () => {
    const h = deriveHealth(
      makeResource({
        guard: { psi: { memory: 'warning', io: 'ok' }, limits: makeResource().guard.limits },
      }),
    )
    expect(h.level).toBe('busy')
  })

  it('会话 CPU 超 80% 配额 → busy', () => {
    const h = deriveHealth(
      makeResource({
        sessions: [makeSession({ cpu: { cores: 5.0, quotaCores: 5.6, throttleRatio: 0 } })],
      }),
    )
    expect(h.level).toBe('busy')
  })

  it('磁盘 critical → critical', () => {
    const h = deriveHealth(
      makeResource({
        disk: {
          status: 'critical',
          path: '/data/tasks',
          totalBytes: 100,
          availableBytes: 5,
          usedBytes: 95,
          warningPercent: 80,
          blockPercent: 95,
          usedPercent: 95,
        },
      }),
    )
    expect(h.level).toBe('critical')
    expect(h.text).toContain('磁盘')
  })

  it('Metadata runway critical → critical', () => {
    const resource = makeResource()
    const h = deriveHealth(
      makeResource({
        btrfs: {
          ...resource.btrfs,
          health: {
            status: 'critical',
            path: '/data/tasks',
            metadataRunway: {
              chunks: 3.567,
              currentChunks: 3.567,
              expandableChunks: 0,
              chunkSizeBytes: 1024 ** 3,
              warningChunks: 8,
              criticalChunks: 4,
            },
          },
        },
      }),
    )
    expect(h).toEqual({
      level: 'critical',
      text: 'BTRFS 元数据安全余量不足（3.6 块）',
      issueKeys: ['btrfs-metadata'],
    })
  })

  it('Metadata runway warning → busy', () => {
    const resource = makeResource()
    const h = deriveHealth(
      makeResource({
        btrfs: {
          ...resource.btrfs,
          health: {
            status: 'warning',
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
        },
      }),
    )
    expect(h).toEqual({
      level: 'busy',
      text: 'BTRFS 元数据安全余量偏低（7.5 块）',
      issueKeys: ['btrfs-metadata'],
    })
  })

  it('PSI unavailable（平台不支持/读取失败）不产生压力问题项', () => {
    // 回归：Windows/macOS 无 PSI，不再误报内存/IO 压力
    const h = deriveHealth(
      makeResource({
        guard: {
          psi: { memory: 'unavailable', io: 'unavailable' },
          limits: makeResource().guard.limits,
        },
      }),
    )
    expect(h.level).toBe('ok')
    expect(h.issueKeys).toEqual([])
  })

  it('PSI label：unavailable 显示「暂不可获取」，不伪造成正常或故障', () => {
    expect(psiLabel('unavailable')).toBe('暂不可获取')
    expect(psiLabel('ok')).toBe('正常')
    expect(psiLabel('warning')).toBe('紧张')
    expect(psiLabel('critical')).toBe('高压')
  })

  it('一切正常 → ok', () => {
    const h = deriveHealth(makeResource({ activeSessionCount: 3 }))
    expect(h.level).toBe('ok')
    expect(h.text).toContain('3')
  })

  it('CPU 温度高温会使健康横幅变为 critical', () => {
    const h = deriveHealth(
      makeResource({
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              inputMillicelsius: 90000,
              warningMillicelsius: 80000,
              criticalMillicelsius: 90000,
              status: 'critical',
              hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )
    expect(h).toEqual({
      level: 'critical',
      text: 'CPU 温度过高（90.0°C）',
      issueKeys: ['cpu-overheat-critical'],
    })
  })

  it('CPU 温度预警会使健康横幅变为 busy', () => {
    const h = deriveHealth(
      makeResource({
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              inputMillicelsius: 80000,
              warningMillicelsius: 80000,
              criticalMillicelsius: 90000,
              status: 'warning',
              hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({
      level: 'busy',
      text: 'CPU 温度偏高（80.0°C）',
      issueKeys: ['cpu-overheat-warning'],
    })
  })

  it('CPU 温度预警不会掩盖被熔断会话的 critical 状态', () => {
    const h = deriveHealth(
      makeResource({
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              inputMillicelsius: 85000,
              warningMillicelsius: 80000,
              criticalMillicelsius: 90000,
              status: 'warning',
              hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
        sessions: [makeSession({ breaker: { state: 'interrupted', dimension: 'cpu', since: 1 } })],
      }),
    )

    expect(h).toEqual({
      level: 'critical',
      text: '1 个对话正被系统压制',
      issueKeys: ['sessions-throttled'],
    })
  })

  it('未启用 cgroup 隔离时 CPU 高温仍会显示 critical', () => {
    const h = deriveHealth(
      makeResource({
        isolation: 'noop',
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              inputMillicelsius: 90000,
              warningMillicelsius: 80000,
              criticalMillicelsius: 90000,
              status: 'critical',
              hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({
      level: 'critical',
      text: 'CPU 温度过高（90.0°C）',
      issueKeys: ['cpu-overheat-critical'],
    })
  })

  it('磁盘空间预警不会掩盖 CPU 高温的 critical 状态', () => {
    const h = deriveHealth(
      makeResource({
        disk: {
          status: 'warning',
          path: '/data/tasks',
          totalBytes: 100,
          availableBytes: 15,
          usedBytes: 85,
          warningPercent: 80,
          blockPercent: 95,
          usedPercent: 85,
        },
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              inputMillicelsius: 90000,
              warningMillicelsius: 80000,
              criticalMillicelsius: 90000,
              status: 'critical',
              hardware: { maxMillicelsius: null, criticalMillicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({
      level: 'critical',
      text: 'CPU 温度过高（90.0°C）',
      issueKeys: ['cpu-overheat-critical'],
    })
  })

  it('磁盘空间预警不会掩盖被熔断会话的 critical 状态', () => {
    const h = deriveHealth(
      makeResource({
        disk: {
          status: 'warning',
          path: '/data/tasks',
          totalBytes: 100,
          availableBytes: 15,
          usedBytes: 85,
          warningPercent: 80,
          blockPercent: 95,
          usedPercent: 85,
        },
        sessions: [
          makeSession({ breaker: { state: 'interrupted', dimension: 'memory', since: 1 } }),
        ],
      }),
    )

    expect(h).toEqual({
      level: 'critical',
      text: '1 个对话正被系统压制',
      issueKeys: ['sessions-throttled'],
    })
  })
})

describe('deriveHealth 结构化问题标记', () => {
  it('正常时问题列表为空', () => {
    expect(deriveHealth(makeResource()).issueKeys).toEqual([])
    expect(
      deriveHealth(makeResource({ isolation: 'noop', fallbackReason: 'not-delegated' })).issueKeys,
    ).toEqual([])
  })

  it('磁盘不可读取 → disk-unreadable', () => {
    const h = deriveHealth(
      makeResource({ disk: { ...makeResource().disk, status: 'unavailable', error: 'timeout' } }),
    )
    expect(h.issueKeys).toEqual(['disk-unreadable'])
  })

  it('磁盘不足/紧张 → disk-full / disk-tight', () => {
    const full = { ...makeResource().disk, status: 'critical' as const, usedPercent: 96 }
    expect(deriveHealth(makeResource({ disk: full })).issueKeys).toEqual(['disk-full'])
    const tight = { ...makeResource().disk, status: 'warning' as const, usedPercent: 85 }
    expect(deriveHealth(makeResource({ disk: tight })).issueKeys).toEqual(['disk-tight'])
  })

  it('BTRFS 元数据余量不足（critical 与 warning）→ btrfs-metadata', () => {
    const base = makeResource()
    const health = (chunks: number) => ({
      status: 'ok' as const,
      path: '/data/tasks',
      metadataRunway: {
        chunks,
        currentChunks: 5,
        expandableChunks: 0,
        chunkSizeBytes: 1024 ** 3,
        warningChunks: 8,
        criticalChunks: 4,
      },
    })
    const critical = deriveHealth(
      makeResource({
        btrfs: { ...base.btrfs, health: { ...health(3.5), status: 'critical' as const } },
      }),
    )
    expect(critical.issueKeys).toEqual(['btrfs-metadata'])
    const warning = deriveHealth(
      makeResource({
        btrfs: { ...base.btrfs, health: { ...health(7.5), status: 'warning' as const } },
      }),
    )
    expect(warning.issueKeys).toEqual(['btrfs-metadata'])
  })

  it('被压制/内存高压/IO 高压按来源给出对应键', () => {
    const throttled = deriveHealth(
      makeResource({
        sessions: [makeSession({ breaker: { state: 'interrupted', dimension: 'cpu', since: 1 } })],
      }),
    )
    expect(throttled.issueKeys).toEqual(['sessions-throttled'])

    const combined = deriveHealth(
      makeResource({
        guard: { psi: { memory: 'critical', io: 'critical' }, limits: makeResource().guard.limits },
      }),
    )
    expect(combined.issueKeys).toEqual(['memory-pressure', 'io-pressure'])
  })

  it('PSI warning 与接近配额的 busy 键', () => {
    const h = deriveHealth(
      makeResource({
        guard: { psi: { memory: 'ok', io: 'warning' }, limits: makeResource().guard.limits },
        sessions: [makeSession({ cpu: { cores: 5.0, quotaCores: 5.6, throttleRatio: 0 } })],
      }),
    )
    expect(h.level).toBe('busy')
    expect(h.issueKeys).toEqual(['io-pressure', 'near-cpu-limit'])
  })
})

describe('usageTextColor', () => {
  it('正常返回空串沿用默认灰，到预警/危险线才染黄/红', () => {
    expect(usageTextColor(50, 80, 95)).toBe('')
    expect(usageTextColor(80, 80, 95)).toBe('text-yellow-600')
    expect(usageTextColor(94, 80, 95)).toBe('text-yellow-600')
    expect(usageTextColor(95, 80, 95)).toBe('text-destructive')
  })
})

describe('sortSessions', () => {
  it('被压制的会话置顶，其余按内存降序', () => {
    const low = makeSession({
      sessionId: 'low',
      memory: { currentBytes: 100, peakBytes: 100, maxBytes: 1000, oomKilled: false },
    })
    const high = makeSession({
      sessionId: 'high',
      memory: { currentBytes: 500, peakBytes: 500, maxBytes: 1000, oomKilled: false },
    })
    const broken = makeSession({
      sessionId: 'broken',
      memory: { currentBytes: 10, peakBytes: 10, maxBytes: 1000, oomKilled: false },
      breaker: { state: 'interrupted', dimension: 'memory', since: 1 },
    })
    const sorted = sortSessions([low, high, broken])
    expect(sorted.map((s) => s.sessionId)).toEqual(['broken', 'high', 'low'])
  })

  it('不修改原数组', () => {
    const arr = [makeSession({ sessionId: 'a' }), makeSession({ sessionId: 'b' })]
    const copy = [...arr]
    sortSessions(arr)
    expect(arr).toEqual(copy)
  })
})

describe('formatters', () => {
  it('formatBytes', () => {
    expect(formatBytes(1024 * 1024 * 1024 * 2)).toBe('2.0 GiB')
    expect(formatBytes(1024 * 1024 * 5)).toBe('5.0 MiB')
    expect(formatBytes(1024 * 3)).toBe('3.0 KiB')
    expect(formatBytes(300)).toBe('300 B')
  })

  it('formatCores', () => {
    expect(formatCores(5.6)).toBe('5.6')
  })

  it('formats millidegree readings as Celsius with one decimal place', () => {
    expect(formatTemperature(41125)).toBe('41.1°C')
    expect(formatTemperature(null)).toBe('不可读取')
  })

  it('formatBps', () => {
    expect(formatBps(1024 * 1024 * 12)).toBe('12.0 MiB/s')
    expect(formatBps(0)).toBe('0 B/s')
  })

  it('formatAgo', () => {
    expect(formatAgo(2000)).toBe('刚刚')
    expect(formatAgo(30_000)).toBe('30 秒前')
    expect(formatAgo(120_000)).toBe('2 分钟前')
  })
})

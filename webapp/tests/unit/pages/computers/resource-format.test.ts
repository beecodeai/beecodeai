/**
 * 系统资源页纯展示逻辑单测
 *
 * 测试意图：deriveHealth 的分档优先级、sortSessions 的排序规则、
 * 格式化函数的边界。这些是纯函数逻辑（非 UI），需覆盖。
 */

import { describe, expect, it } from 'vitest'
import type { DaemonResource, DaemonResourceSession } from '@/lib/schemas/computer-capabilities'
import {
  btrfsHealthSummary,
  btrfsSubvolumeSummary,
  deriveHealth,
  formatAgo,
  formatBps,
  formatBytes,
  formatCores,
  formatTemperature,
  sortSessions,
} from '@/pages/computers/resource-format'

describe('BTRFS 展示摘要', () => {
  it('显示 metadata runway 及当前/可扩 chunk', () => {
    expect(
      btrfsHealthSummary({
        status: 'warning',
        path: '/data/tasks',
        metadata_runway: {
          chunks: 7.567,
          current_chunks: 5.567,
          expandable_chunks: 2,
          chunk_size_bytes: 1024 ** 3,
          warning_chunks: 8,
          critical_chunks: 4,
        },
      }),
    ).toBe('预警 · 7.6 chunks · 当前 5.6 + 可扩 2')
  })

  it('非 BTRFS 和采集失败显示明确的灰态文本', () => {
    expect(btrfsHealthSummary({ status: 'not_btrfs', path: '/data/tasks' })).toBe('非 BTRFS')
    expect(
      btrfsHealthSummary({ status: 'unavailable', path: '/data/tasks', error: 'timeout' }),
    ).toBe('不可读取：timeout')
  })

  it('显示总数、Task、嵌套和过期残留子卷数', () => {
    expect(
      btrfsSubvolumeSummary({
        status: 'ok',
        total: 168,
        task: 140,
        nested: 3,
        expired_closed: 2,
      }),
    ).toBe('总计 168 · Task 树 140 · 嵌套 3 · 过期残留 2')
  })
})

function makeSession(over: Partial<DaemonResourceSession> = {}): DaemonResourceSession {
  return {
    session_id: 's1',
    task_id: 't1',
    agent_id: 'a1',
    runtime_type: 'claude',
    task_title: 'T',
    agent_display_name: 'A',
    isolation: 'cgroup',
    cpu: { cores: 1, quota_cores: 5.6, throttle_ratio: 0 },
    memory: { current_bytes: 100, peak_bytes: 100, max_bytes: 1000, oom_killed: false },
    io: { read_bps: 0, write_bps: 0 },
    pids: { current: 10, max: 512 },
    breaker: { state: 'normal', dimension: null, since: null },
    ...over,
  }
}

function makeResource(over: Partial<DaemonResource> = {}): DaemonResource {
  return {
    isolation: 'cgroup',
    fallback_reason: null,
    guard: {
      psi: { memory: 'ok', io: 'ok' },
      limits: { cpu_cores: 11, memory_high_bytes: 1, memory_max_bytes: 2 },
    },
    disk: {
      status: 'ok',
      path: '/data/tasks',
      total_bytes: 100,
      available_bytes: 80,
      used_bytes: 20,
      warning_percent: 80,
      block_percent: 95,
      used_percent: 20,
    },
    btrfs: {
      health: {
        status: 'ok',
        path: '/data/tasks',
        metadata_runway: {
          chunks: 26,
          current_chunks: 16,
          expandable_chunks: 10,
          chunk_size_bytes: 1024 ** 3,
          warning_chunks: 8,
          critical_chunks: 4,
        },
      },
      subvolumes: { status: 'ok', total: 168, task: 140, nested: 0, expired_closed: 0 },
    },
    thermal: { sensors: [] },
    active_session_count: 0,
    sessions: [],
    ...over,
  }
}

describe('deriveHealth', () => {
  it('全局 noop 且磁盘正常 → ok，不视为系统异常', () => {
    const h = deriveHealth(makeResource({ isolation: 'noop', fallback_reason: 'not-delegated' }))
    expect(h.level).toBe('ok')
    expect(h.text).toContain('未启用 cgroup')
  })

  it('有会话被压制 → critical', () => {
    const h = deriveHealth(
      makeResource({
        active_session_count: 1,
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
        sessions: [makeSession({ cpu: { cores: 5.0, quota_cores: 5.6, throttle_ratio: 0 } })],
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
          total_bytes: 100,
          available_bytes: 5,
          used_bytes: 95,
          warning_percent: 80,
          block_percent: 95,
          used_percent: 95,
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
            metadata_runway: {
              chunks: 3.567,
              current_chunks: 3.567,
              expandable_chunks: 0,
              chunk_size_bytes: 1024 ** 3,
              warning_chunks: 8,
              critical_chunks: 4,
            },
          },
        },
      }),
    )
    expect(h).toEqual({ level: 'critical', text: 'BTRFS 元数据安全余量不足（3.6 chunks）' })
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
            metadata_runway: {
              chunks: 7.5,
              current_chunks: 5.5,
              expandable_chunks: 2,
              chunk_size_bytes: 1024 ** 3,
              warning_chunks: 8,
              critical_chunks: 4,
            },
          },
        },
      }),
    )
    expect(h).toEqual({ level: 'busy', text: 'BTRFS 元数据安全余量偏低（7.5 chunks）' })
  })

  it('嵌套或过期 Task 子卷只产生 lifecycle warning', () => {
    const resource = makeResource()
    const h = deriveHealth(
      makeResource({
        btrfs: {
          ...resource.btrfs,
          subvolumes: { status: 'ok', total: 168, task: 140, nested: 3, expired_closed: 2 },
        },
      }),
    )
    expect(h).toEqual({ level: 'busy', text: 'Task 子卷生命周期异常（嵌套 3 · 过期残留 2）' })
  })

  it('一切正常 → ok', () => {
    const h = deriveHealth(makeResource({ active_session_count: 3 }))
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
              input_millicelsius: 90000,
              warning_millicelsius: 80000,
              critical_millicelsius: 90000,
              status: 'critical',
              hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )
    expect(h).toEqual({ level: 'critical', text: 'CPU 温度过高（90.0°C）' })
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
              input_millicelsius: 80000,
              warning_millicelsius: 80000,
              critical_millicelsius: 90000,
              status: 'warning',
              hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({ level: 'busy', text: 'CPU 温度偏高（80.0°C）' })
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
              input_millicelsius: 85000,
              warning_millicelsius: 80000,
              critical_millicelsius: 90000,
              status: 'warning',
              hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
        sessions: [makeSession({ breaker: { state: 'interrupted', dimension: 'cpu', since: 1 } })],
      }),
    )

    expect(h).toEqual({ level: 'critical', text: '1 个会话正被系统压制' })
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
              input_millicelsius: 90000,
              warning_millicelsius: 80000,
              critical_millicelsius: 90000,
              status: 'critical',
              hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({ level: 'critical', text: 'CPU 温度过高（90.0°C）' })
  })

  it('磁盘空间预警不会掩盖 CPU 高温的 critical 状态', () => {
    const h = deriveHealth(
      makeResource({
        disk: {
          status: 'warning',
          path: '/data/tasks',
          total_bytes: 100,
          available_bytes: 15,
          used_bytes: 85,
          warning_percent: 80,
          block_percent: 95,
          used_percent: 85,
        },
        thermal: {
          sensors: [
            {
              id: 'cpu.package',
              category: 'cpu',
              source: 'hwmon',
              driver: 'k10temp',
              label: 'Tctl',
              input_millicelsius: 90000,
              warning_millicelsius: 80000,
              critical_millicelsius: 90000,
              status: 'critical',
              hardware: { max_millicelsius: null, critical_millicelsius: null, alarm: null },
              error: null,
            },
          ],
        },
      }),
    )

    expect(h).toEqual({ level: 'critical', text: 'CPU 温度过高（90.0°C）' })
  })

  it('磁盘空间预警不会掩盖被熔断会话的 critical 状态', () => {
    const h = deriveHealth(
      makeResource({
        disk: {
          status: 'warning',
          path: '/data/tasks',
          total_bytes: 100,
          available_bytes: 15,
          used_bytes: 85,
          warning_percent: 80,
          block_percent: 95,
          used_percent: 85,
        },
        sessions: [
          makeSession({ breaker: { state: 'interrupted', dimension: 'memory', since: 1 } }),
        ],
      }),
    )

    expect(h).toEqual({ level: 'critical', text: '1 个会话正被系统压制' })
  })
})

describe('sortSessions', () => {
  it('被压制的会话置顶，其余按内存降序', () => {
    const low = makeSession({
      session_id: 'low',
      memory: { current_bytes: 100, peak_bytes: 100, max_bytes: 1000, oom_killed: false },
    })
    const high = makeSession({
      session_id: 'high',
      memory: { current_bytes: 500, peak_bytes: 500, max_bytes: 1000, oom_killed: false },
    })
    const broken = makeSession({
      session_id: 'broken',
      memory: { current_bytes: 10, peak_bytes: 10, max_bytes: 1000, oom_killed: false },
      breaker: { state: 'interrupted', dimension: 'memory', since: 1 },
    })
    const sorted = sortSessions([low, high, broken])
    expect(sorted.map((s) => s.session_id)).toEqual(['broken', 'high', 'low'])
  })

  it('不修改原数组', () => {
    const arr = [makeSession({ session_id: 'a' }), makeSession({ session_id: 'b' })]
    const copy = [...arr]
    sortSessions(arr)
    expect(arr).toEqual(copy)
  })
})

describe('formatters', () => {
  it('formatBytes', () => {
    expect(formatBytes(1024 * 1024 * 1024 * 2)).toBe('2.0 GB')
    expect(formatBytes(1024 * 1024 * 5)).toBe('5 MB')
    expect(formatBytes(1024 * 3)).toBe('3 KB')
  })

  it('formatCores', () => {
    expect(formatCores(5.6)).toBe('5.6')
  })

  it('formats millidegree readings as Celsius with one decimal place', () => {
    expect(formatTemperature(41125)).toBe('41.1°C')
    expect(formatTemperature(null)).toBe('不可读取')
  })

  it('formatBps', () => {
    expect(formatBps(1024 * 1024 * 12)).toBe('12.0 MB/s')
    expect(formatBps(0)).toBe('0 B/s')
  })

  it('formatAgo', () => {
    expect(formatAgo(2000)).toBe('刚刚')
    expect(formatAgo(30_000)).toBe('30 秒前')
    expect(formatAgo(120_000)).toBe('2 分钟前')
  })
})

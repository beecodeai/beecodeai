/**
 * src/resources/resource-monitor.ts 单元测试
 *
 * 使用 fake scope + spy registry/callbacks 测试监控逻辑。
 */
import { describe, expect, it } from 'vitest'
import type { ResourceStats, RuntimeResourceScope } from '../../src/resources/interface'
import {
  type AuditInfo,
  type CircuitBreakerEvent,
  computeCpuPercent,
  computeIoRate,
  isThrottlingGrowing,
  ResourceMonitor,
} from '../../src/resources/resource-monitor'

/** 创建默认的 ResourceStats */
function makeStats(overrides: Partial<ResourceStats> = {}): ResourceStats {
  return {
    cpuUsageUsec: 0,
    cpuThrottledUsec: 0,
    cpuNrThrottled: 0,
    memoryCurrent: 0,
    memoryPeak: 0,
    memoryAnon: 0,
    memoryFile: 0,
    memoryEvents: { high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
    pidsCurrent: 0,
    ioStats: [],
    cpuPressure: {
      some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
    },
    memoryPressure: {
      some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
    },
    ioPressure: {
      some: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
      full: { avg10: 0, avg60: 0, avg300: 0, total: 0 },
    },
    ...overrides,
  }
}

/** 创建简单的 fake registry */
function makeFakeRegistry() {
  const entries = new Map<
    string,
    { sessionId: string; taskId: string; agentId: string; status: string; lastActiveAt: number }
  >()
  const interrupted = new Set<string>()
  const closed = new Set<string>()

  return {
    entries,
    interrupted,
    closed,
    get(sessionId: string) {
      return entries.get(sessionId)
    },
    async interrupt(sessionId: string) {
      interrupted.add(sessionId)
    },
    async close(sessionId: string) {
      closed.add(sessionId)
      entries.delete(sessionId)
    },
    registerEntry(sessionId: string, taskId = 'task-1', agentId = 'agent-1') {
      entries.set(sessionId, {
        sessionId,
        taskId,
        agentId,
        status: 'turn-running',
        lastActiveAt: Date.now(),
      })
    },
    touchEntry(sessionId: string) {
      const entry = entries.get(sessionId)
      if (entry) entry.lastActiveAt = Date.now()
    },
  }
}

describe('computeCpuPercent', () => {
  it('computes CPU percentage from delta', () => {
    const prev = { timestamp: 1000, stats: makeStats({ cpuUsageUsec: 0 }) }
    const curr = { timestamp: 4000, stats: makeStats({ cpuUsageUsec: 300000 }) }
    expect(computeCpuPercent(prev, curr)).toBeCloseTo(10)
  })

  it('returns 0 for zero delta time', () => {
    const prev = { timestamp: 1000, stats: makeStats({ cpuUsageUsec: 0 }) }
    const curr = { timestamp: 1000, stats: makeStats({ cpuUsageUsec: 100 }) }
    expect(computeCpuPercent(prev, curr)).toBe(0)
  })

  it('handles multi-core CPU (can exceed 100%)', () => {
    const prev = { timestamp: 0, stats: makeStats({ cpuUsageUsec: 0 }) }
    const curr = { timestamp: 1000, stats: makeStats({ cpuUsageUsec: 800000 }) }
    expect(computeCpuPercent(prev, curr)).toBeCloseTo(80)
  })
})

describe('isThrottlingGrowing', () => {
  it('returns true when nr_throttled increases', () => {
    const prev = { timestamp: 0, stats: makeStats({ cpuNrThrottled: 5 }) }
    const curr = { timestamp: 1000, stats: makeStats({ cpuNrThrottled: 8 }) }
    expect(isThrottlingGrowing(prev, curr)).toBe(true)
  })

  it('returns false when nr_throttled unchanged', () => {
    const prev = { timestamp: 0, stats: makeStats({ cpuNrThrottled: 5 }) }
    const curr = { timestamp: 1000, stats: makeStats({ cpuNrThrottled: 5 }) }
    expect(isThrottlingGrowing(prev, curr)).toBe(false)
  })
})

describe('computeIoRate', () => {
  it('computes IO bytes per second', () => {
    const prev = {
      timestamp: 0,
      stats: makeStats({ ioStats: [{ device: '8:0', rbytes: 0, wbytes: 0, rios: 0, wios: 0 }] }),
    }
    const curr = {
      timestamp: 1000,
      stats: makeStats({
        ioStats: [{ device: '8:0', rbytes: 500, wbytes: 500, rios: 5, wios: 5 }],
      }),
    }
    expect(computeIoRate(prev, curr)).toBeCloseTo(1000) // 1000 bytes/sec
  })
})

describe('ResourceMonitor', () => {
  describe('basic lifecycle', () => {
    it('start/stop without errors', () => {
      const guard = { listActiveScopes: () => [] } as any
      const registry = makeFakeRegistry() as any
      const monitor = new ResourceMonitor(guard, registry)

      monitor.start()
      monitor.stop()
    })

    it('start is idempotent', () => {
      const guard = { listActiveScopes: () => [] } as any
      const registry = makeFakeRegistry() as any
      const monitor = new ResourceMonitor(guard, registry)

      monitor.start()
      monitor.start()
      monitor.stop()
    })
  })

  describe('CPU circuit breaker', () => {
    it('triggers interrupt then kill after sustained CPU saturation + output stall', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      // 持续高 CPU stats（每次递增 9ms CPU / 10ms 间隔 = 90%），nr_throttled 持续增长
      let callIdx = 0
      const highCpuScope: RuntimeResourceScope = {
        sessionId: 'session-1',
        async attachPid() {},
        async stats() {
          callIdx++
          return makeStats({
            cpuUsageUsec: callIdx * 9000,
            cpuNrThrottled: callIdx * 2,
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = { listActiveScopes: () => [highCpuScope] } as any
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-1')
      // 设置 lastActiveAt 为很久以前，模拟输出停滞
      registry.entries.get('session-1')!.lastActiveAt = Date.now() - 60_000

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuSaturationRatio: 0.85,
          cpuOutputStallMs: 30_000,
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 500))
      monitor.stop()

      const interrupts = events.filter((e) => e.action === 'interrupt')
      const kills = events.filter((e) => e.action === 'kill')
      expect(interrupts.length).toBeGreaterThanOrEqual(1)
      expect(kills.length).toBeGreaterThanOrEqual(1)

      expect(audits.length).toBeGreaterThanOrEqual(1)
      expect(audits[0].action).toBe('kill')
      expect(audits[0].sessionId).toBe('session-1')
      expect(audits[0].dimension).toBe('cpu')
    })

    it('does NOT trigger kill when turn is still active (not stalled)', async () => {
      const events: CircuitBreakerEvent[] = []

      let callIdx = 0
      const highCpuScope: RuntimeResourceScope = {
        sessionId: 'session-active',
        async attachPid() {},
        async stats() {
          callIdx++
          return makeStats({
            cpuUsageUsec: callIdx * 9000,
            cpuNrThrottled: callIdx * 2,
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = { listActiveScopes: () => [highCpuScope] } as any
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-active')
      // lastActiveAt 是最新的 → turn 没有停滞 → 不应该 kill

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuSaturationRatio: 0.85,
          cpuOutputStallMs: 30_000,
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      monitor.stop()

      // turn 仍在活跃（lastActiveAt 是最近的），不应该 kill
      const kills = events.filter((e) => e.action === 'kill')
      expect(kills).toHaveLength(0)
    })

    it('skips sessions with Noop scope (stats all zero)', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 'session-noop',
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
      }

      const guard = { listActiveScopes: () => [scope] } as any
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-noop')

      const monitor = new ResourceMonitor(guard, registry, {
        sampleIntervalMs: 10,
        cpuSustainedWindowMs: 50,
        graceMs: 20,
        cpuSaturationRatio: 0.85,
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 200))
      monitor.stop()

      expect(events).toHaveLength(0)
    })
  })

  describe('session state cleanup', () => {
    it('removes state after kill', async () => {
      let callIdx = 0
      const scope: RuntimeResourceScope = {
        sessionId: 'session-cleanup',
        async attachPid() {},
        async stats() {
          callIdx++
          return makeStats({
            cpuUsageUsec: callIdx * 9000,
            cpuNrThrottled: callIdx * 2,
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = { listActiveScopes: () => [scope] } as any
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-cleanup')
      // 模拟输出停滞
      registry.entries.get('session-cleanup')!.lastActiveAt = Date.now() - 60_000

      const monitor = new ResourceMonitor(guard, registry, {
        sampleIntervalMs: 10,
        cpuSustainedWindowMs: 30,
        graceMs: 10,
        cpuSaturationRatio: 0.85,
        cpuOutputStallMs: 5_000,
      })

      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      monitor.stop()

      expect(monitor.getSessionState('session-cleanup')).toBeUndefined()
    })
  })
})

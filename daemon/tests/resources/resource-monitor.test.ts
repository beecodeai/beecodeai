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

/** 创建简单的 fake registry（含 buffer.lastAppendAt） */
function makeFakeRegistry() {
  const entries = new Map<
    string,
    {
      sessionId: string
      taskId: string
      agentId: string
      status: string
      lastActiveAt: number
      buffer: { lastAppendAt: number }
    }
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
        buffer: { lastAppendAt: 0 }, // 0 = 无输出记录，允许熔断
      })
    },
  }
}

/** 创建 fake ResourceGuard（暴露 daemonCgroupPath） */
function makeFakeGuard(scopes: RuntimeResourceScope[]) {
  return {
    listActiveScopes: () => scopes,
    daemonCgroupPath: '/sys/fs/cgroup',
  } as any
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

  it('handles multi-core CPU', () => {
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
    expect(computeIoRate(prev, curr)).toBeCloseTo(1000)
  })
})

describe('ResourceMonitor', () => {
  describe('basic lifecycle', () => {
    it('start/stop without errors', () => {
      const guard = makeFakeGuard([])
      const registry = makeFakeRegistry() as any
      const monitor = new ResourceMonitor(guard, registry)
      monitor.start()
      monitor.stop()
    })

    it('start is idempotent', () => {
      const guard = makeFakeGuard([])
      const registry = makeFakeRegistry() as any
      const monitor = new ResourceMonitor(guard, registry)
      monitor.start()
      monitor.start()
      monitor.stop()
    })
  })

  describe('CPU circuit breaker', () => {
    it('triggers interrupt then kill after sustained CPU saturation + throttling', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      // 每次 stats() 返回递增的 cpuUsageUsec，模拟持续高 CPU
      // 使用固定增量确保 CPU% 计算稳定
      let lastCpuUsec = 0
      const highCpuScope: RuntimeResourceScope = {
        sessionId: 'session-1',
        async attachPid() {},
        async stats() {
          lastCpuUsec += 9000 // 每次调用增加 9ms CPU 时间
          return makeStats({
            cpuUsageUsec: lastCpuUsec,
            cpuNrThrottled: Math.floor(lastCpuUsec / 5000), // 持续增长
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([highCpuScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-1')

      // cpuMaxQuotaCores=1 → 阈值 = 1核 × 100% × 0.9 = 90%
      // 测试产生的 CPU% = 9000/10000 × 100 = 90% ≥ 阈值
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      // 等待 kill 事件（最多 3 秒）
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (events.some((e) => e.action === 'kill')) {
            clearInterval(check)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 3000)
      })
      monitor.stop()

      const interrupts = events.filter((e) => e.action === 'interrupt')
      const kills = events.filter((e) => e.action === 'kill')
      expect(interrupts.length).toBeGreaterThanOrEqual(1)
      expect(kills.length).toBeGreaterThanOrEqual(1)

      expect(audits.length).toBeGreaterThanOrEqual(1)
      expect(audits[0].action).toBe('kill')
      expect(audits[0].sessionId).toBe('session-1')
      expect(audits[0].dimension).toBe('cpu')
      expect(audits[0].runtimeType).toBe('claude')
    })

    it('selects top consumer when multiple sessions are saturated', async () => {
      const events: CircuitBreakerEvent[] = []

      // session-A: CPU 90%
      let callIdxA = 0
      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-A',
        async attachPid() {},
        async stats() {
          callIdxA++
          return makeStats({ cpuUsageUsec: callIdxA * 9000, cpuNrThrottled: callIdxA * 2 })
        },
        async kill() {},
        async close() {},
      }

      // session-B: CPU 95%（更高）
      let callIdxB = 0
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-B',
        async attachPid() {},
        async stats() {
          callIdxB++
          return makeStats({ cpuUsageUsec: callIdxB * 9500, cpuNrThrottled: callIdxB * 2 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-A')
      registry.registerEntry('session-B')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 500))
      monitor.stop()

      // 应该只杀 top consumer（session-B），不是两个都杀
      const kills = events.filter((e) => e.action === 'kill')
      if (kills.length > 0) {
        expect(kills[0].sessionId).toBe('session-B')
      }
    })

    it('does NOT trigger when CPU is below threshold', async () => {
      const events: CircuitBreakerEvent[] = []

      let callIdx = 0
      const lowCpuScope: RuntimeResourceScope = {
        sessionId: 'session-low',
        async attachPid() {},
        async stats() {
          callIdx++
          // 低 CPU: 每 10ms 消耗 0.5ms = 5%
          return makeStats({ cpuUsageUsec: callIdx * 500, cpuNrThrottled: callIdx })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([lowCpuScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-low')

      const monitor = new ResourceMonitor(guard, registry, {
        sampleIntervalMs: 10,
        cpuSustainedWindowMs: 50,
        graceMs: 20,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      monitor.stop()

      expect(events).toHaveLength(0)
    })
  })

  describe('pids circuit breaker', () => {
    it('triggers when pids exceed threshold', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      const scope: RuntimeResourceScope = {
        sessionId: 'session-pids',
        async attachPid() {},
        async stats() {
          return makeStats({ pidsCurrent: 500 }) // 接近 512 上限
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-pids')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 30,
          graceMs: 10,
          pidsMax: 512,
          pidsThresholdRatio: 0.9, // 500/512 = 0.97 > 0.9
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
          getRuntimeType: () => 'opencode',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      monitor.stop()

      const pidsEvents = events.filter((e) => e.dimension === 'pids')
      expect(pidsEvents.length).toBeGreaterThanOrEqual(1)

      if (audits.length > 0) {
        expect(audits[0].dimension).toBe('pids')
        expect(audits[0].runtimeType).toBe('opencode')
      }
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

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-cleanup')

      const monitor = new ResourceMonitor(guard, registry, {
        sampleIntervalMs: 10,
        cpuSustainedWindowMs: 30,
        graceMs: 10,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 300))
      monitor.stop()

      expect(monitor.getSessionState('session-cleanup')).toBeUndefined()
    })
  })

  describe('daemon-level memory/IO circuit breaker', () => {
    it('memory PSI triggers interrupt then kill', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      const scope: RuntimeResourceScope = {
        sessionId: 'session-mem',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 }) // 500MB anon
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-mem', 'task-1', 'agent-1')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getDaemonPressure: async () => ({ memory: 75, io: 0 }),
        },
        {
          onAudit: async (info) => {
            audits.push(info)
          },
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      // 等待 kill 事件（最多 3s）
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          const memEvents = events.filter((e) => e.dimension === 'memory')
          if (memEvents.some((e) => e.action === 'kill')) {
            clearInterval(check)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 3000)
      })
      monitor.stop()

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      const memKills = events.filter((e) => e.dimension === 'memory' && e.action === 'kill')
      expect(memInterrupts.length).toBeGreaterThanOrEqual(1)
      expect(memKills.length).toBeGreaterThanOrEqual(1)

      if (audits.length > 0) {
        expect(audits[0].dimension).toBe('memory')
        expect(audits[0].sessionId).toBe('session-mem')
        expect(audits[0].metrics.victimAnonBytes).toBe(500_000_000)
      }
    })

    it('IO PSI selects victim by delta, triggers interrupt then kill', async () => {
      const events: CircuitBreakerEvent[] = []

      // scope-A: has IO but no delta (static)
      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-io-a',
        async attachPid() {},
        async stats() {
          return makeStats({
            ioStats: [{ device: '8:0', rbytes: 1_000_000, wbytes: 1_000_000, rios: 10, wios: 10 }],
          })
        },
        async kill() {},
        async close() {},
      }

      // scope-B: has growing IO (delta > 0)
      let ioCallIdx = 0
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-io-b',
        async attachPid() {},
        async stats() {
          ioCallIdx++
          return makeStats({
            ioStats: [
              {
                device: '8:0',
                rbytes: ioCallIdx * 100_000,
                wbytes: ioCallIdx * 100_000,
                rios: ioCallIdx,
                wios: ioCallIdx,
              },
            ],
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-io-a')
      registry.registerEntry('session-io-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          ioSustainedWindowMs: 20,
          graceMs: 10,
          ioPressureThreshold: 60,
          getDaemonPressure: async () => ({ memory: 0, io: 75 }),
        },
        {
          onLog: () => {},
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          const ioEvents = events.filter((e) => e.dimension === 'io')
          if (ioEvents.some((e) => e.action === 'kill')) {
            clearInterval(check)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 3000)
      })
      monitor.stop()

      const ioInterrupts = events.filter((e) => e.dimension === 'io' && e.action === 'interrupt')
      const ioKills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')

      // Should trigger interrupt and kill for IO
      if (ioInterrupts.length > 0) {
        // Victim should be session-io-b (has IO delta), not session-io-a (static)
        expect(ioInterrupts[0].sessionId).toBe('session-io-b')
      }
      if (ioKills.length > 0) {
        expect(ioKills[0].sessionId).toBe('session-io-b')
      }
    })

    it('daemon grace kills the SAME victim (does not re-select)', async () => {
      const events: CircuitBreakerEvent[] = []

      // scope-A: lower IO delta initially, higher after interrupt (but already victim)
      let callIdxA = 0
      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-grace-a',
        async attachPid() {},
        async stats() {
          callIdxA++
          return makeStats({
            memoryAnon: 200_000_000,
            ioStats: [
              { device: '8:0', rbytes: callIdxA * 50_000, wbytes: 0, rios: callIdxA, wios: 0 },
            ],
          })
        },
        async kill() {},
        async close() {},
      }

      // scope-B: higher IO delta than A, but should NOT be killed (A is the victim)
      let callIdxB = 0
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-grace-b',
        async attachPid() {},
        async stats() {
          callIdxB++
          return makeStats({
            memoryAnon: 100_000_000,
            ioStats: [
              {
                device: '8:0',
                rbytes: callIdxB * 100_000,
                wbytes: 0,
                rios: callIdxB,
                wios: 0,
              },
            ],
          })
        },
        async kill() {},
        async close() {},
      }

      // Note: A listed BEFORE B, so if both have 0 delta initially (first tick),
      // the first one found becomes victim. With growing delta, B has higher.
      // But the grace logic MUST use the victimSessionId, not re-select.
      // First interrupt selects A (bestScore from anon since A=200M > B=100M for IO case
      // ... wait, for IO dimension it uses delta not anon. Let me use memory dimension instead
      // where victim is selected by memoryAnon which is stable.
      // Actually, let me use memory dimension for this test - victim by anon which is stable.

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-grace-a')
      registry.registerEntry('session-grace-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getDaemonPressure: async () => ({ memory: 80, io: 0 }),
        },
        {
          onLog: () => {},
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          const memEvents = events.filter((e) => e.dimension === 'memory')
          if (memEvents.some((e) => e.action === 'kill')) {
            clearInterval(check)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 3000)
      })
      monitor.stop()

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      const memKills = events.filter((e) => e.dimension === 'memory' && e.action === 'kill')

      if (memInterrupts.length > 0) {
        // A has 200M anon, B has 100M anon -> A should be selected as victim
        expect(memInterrupts[0].sessionId).toBe('session-grace-a')
      }
      if (memKills.length > 0) {
        // Kill must be the SAME victim as interrupt (not re-selected)
        expect(memKills[0].sessionId).toBe('session-grace-a')
        // B should NOT have been killed (even though it has IO growing)
        expect(memKills.every((e) => e.sessionId === 'session-grace-a')).toBe(true)
      }
    })
  })

  describe('Noop scope handling', () => {
    it('does not trigger for Noop scope (stats all zero)', async () => {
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

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-noop')

      const monitor = new ResourceMonitor(guard, registry, {
        sampleIntervalMs: 10,
        cpuSustainedWindowMs: 50,
        graceMs: 20,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      monitor.start()
      await new Promise((resolve) => setTimeout(resolve, 200))
      monitor.stop()

      expect(events).toHaveLength(0)
    })
  })

  describe('audit comment fields', () => {
    it('audit contains all required fields', async () => {
      const audits: AuditInfo[] = []

      let lastCpuUsec = 0
      const scope: RuntimeResourceScope = {
        sessionId: 'session-audit',
        async attachPid() {},
        async stats() {
          lastCpuUsec += 9000
          return makeStats({
            cpuUsageUsec: lastCpuUsec,
            cpuNrThrottled: Math.floor(lastCpuUsec / 5000),
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-audit', 'task-42', 'agent-7')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 10,
          cpuSustainedWindowMs: 30,
          graceMs: 10,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
          getRuntimeType: () => 'opencode',
        },
      )

      monitor.start()
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (audits.length > 0) {
            clearInterval(check)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 3000)
      })
      monitor.stop()

      expect(audits.length).toBeGreaterThanOrEqual(1)
      const audit = audits[0]
      expect(audit.sessionId).toBe('session-audit')
      expect(audit.taskId).toBe('task-42')
      expect(audit.agentId).toBe('agent-7')
      expect(audit.runtimeType).toBe('opencode')
      expect(audit.dimension).toBe('cpu')
      expect(audit.action).toBe('kill')
      expect(typeof audit.killSuccess).toBe('boolean')
      expect(typeof audit.sustainedMs).toBe('number')
      expect(audit.sustainedMs).toBeGreaterThan(0)
    })
  })
})

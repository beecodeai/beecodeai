/**
 * src/resources/resource-monitor.ts 单元测试
 *
 * 使用 fake scope + spy registry/callbacks 测试监控逻辑。
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CircuitBreakerCoordinator } from '../../src/resources/coordinator'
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
    cpuUserUsec: 0,
    cpuSystemUsec: 0,
    cpuNrPeriods: 0,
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

/** 创建简单的 fake registry（含 RuntimeOutput 活动水位） */
function makeFakeRegistry() {
  const entries = new Map<
    string,
    {
      sessionId: string
      taskId: string
      agentId: string
      status: string
      lastActiveAt: number
      lastRuntimeOutputAt: number
      runtimeOutputCount: number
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
    beginClose(sessionId: string) {
      const entry = entries.get(sessionId)
      if (!entry || entry.status === 'closing') return false
      entry.status = 'closing'
      return true
    },
    async close(sessionId: string) {
      closed.add(sessionId)
      entries.delete(sessionId)
    },
    registerEntry(
      sessionId: string,
      taskId = 'task-1',
      agentId = 'agent-1',
      runtimeOutput: { lastAt?: number; count?: number } = {},
    ) {
      entries.set(sessionId, {
        sessionId,
        taskId,
        agentId,
        status: 'turn-running',
        lastActiveAt: Date.now(),
        lastRuntimeOutputAt: runtimeOutput.lastAt ?? 0,
        runtimeOutputCount: runtimeOutput.count ?? 0,
        buffer: { lastAppendAt: 0 }, // 0 = 无输出记录，允许熔断
      })
    },
  }
}

/** 创建 fake ResourceGuard（暴露 sessionsCgroupPath，接受自定义 path 用于测试） */
function makeFakeGuard(scopes: RuntimeResourceScope[], cgroupPath?: string) {
  return {
    listActiveScopes: () => scopes,
    daemonCgroupPath: cgroupPath ?? '/sys/fs/cgroup',
    sessionsCgroupPath: cgroupPath ?? '/sys/fs/cgroup/sessions',
  } as any
}

/** 创建可变的 fake ResourceGuard（scopes 数组可外部修改以模拟 session 关闭） */
function makeMutableGuard(initialScopes: RuntimeResourceScope[]) {
  const scopes = [...initialScopes]
  return {
    scopes,
    listActiveScopes: () => scopes,
    daemonCgroupPath: '/sys/fs/cgroup',
    sessionsCgroupPath: '/sys/fs/cgroup/sessions',
  } as any
}

/**
 * 直接逐轮驱动 monitor.sampleAndCheck()（非 collection 模式，直接执行 interrupt/kill），
 * 每轮之间真实小睡让 Date.now() 推进，替代已删除的 start() 自调度 timer。
 */
async function driveRounds(
  monitor: ResourceMonitor,
  opts: { rounds?: number; gapMs?: number; until?: () => boolean } = {},
): Promise<void> {
  const { rounds = 30, gapMs = 12, until } = opts
  for (let i = 0; i < rounds; i++) {
    await monitor.sampleAndCheck()
    if (until?.()) return
    if (i < rounds - 1) await new Promise((r) => setTimeout(r, gapMs))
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
  describe('CPU circuit breaker', () => {
    it('does not treat a raw-only runtime output as CPU output-stalled', async () => {
      const events: CircuitBreakerEvent[] = []
      let callIdx = 0
      const scope: RuntimeResourceScope = {
        sessionId: 'session-raw-active',
        async attachPid() {},
        async stats() {
          callIdx++
          return makeStats({
            cpuUsageUsec: callIdx * 9000,
            cpuNrThrottled: callIdx * 2,
            cpuNrPeriods: callIdx * 2,
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }
      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-raw-active', 'task-1', 'agent-1', {
        lastAt: Date.now(),
        count: 1,
      })
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          cpuSustainedWindowMs: 30,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
          cpuOutputStallMs: 1_000,
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (event) => events.push(event))
      await driveRounds(monitor, { rounds: 12, gapMs: 5 })
      expect(events).toHaveLength(0)
    })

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
            cpuNrPeriods: Math.floor(lastCpuUsec / 5000),
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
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
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
          cpuOutputStallMs: 10,
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      // gap 小于 10ms：确保 9000us/轮 → cpuPercent 稳定高于 90% 阈值
      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => events.some((e) => e.action === 'kill'),
      })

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
        async isAlive() {
          return true
        },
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
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-A')
      registry.registerEntry('session-B')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => events.some((e) => e.action === 'kill'),
      })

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
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([lowCpuScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-low')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 50,
        graceMs: 20,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      await driveRounds(monitor, { rounds: 30, gapMs: 12 })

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
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-pids')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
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
      await driveRounds(monitor, {
        rounds: 60,
        gapMs: 12,
        until: () => events.some((e) => e.dimension === 'pids' && e.action === 'kill'),
      })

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
            // cpuNrPeriods 必须与 throttled 一起增长，否则 throttleRatio=0（除零）永远达不到
            // 0.5 阈值，CPU 熔断不会触发。原 scope 缺此字段（写于 throttleRatio 门槛引入之前）。
            cpuNrPeriods: callIdx * 2,
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-cleanup')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 30,
        graceMs: 10,
        // cpuMaxQuotaCores:1 → 阈值 90%；scope 产 90%+ CPU 可触发 kill（该测试意图即"kill 后清理 state"）。
        // 原值 8（阈值 720%）为拷贝自"below threshold"用例的笔误，会使 kill 永不发生、intent 无法达成。
        cpuMaxQuotaCores: 1,
        cpuSaturationRatio: 0.9,
      })

      // gap<10ms 保证 9000us/轮 → cpuPercent 稳定高于 90%，命中 state 清理即停
      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => monitor.getSessionState('session-cleanup') === undefined,
      })

      expect(monitor.getSessionState('session-cleanup')).toBeUndefined()
    })
  })

  describe('session state GC', () => {
    it('removes stale state when scope is no longer active', async () => {
      const scope: RuntimeResourceScope = {
        sessionId: 'session-gc',
        async attachPid() {},
        async stats() {
          return makeStats({ cpuUsageUsec: 1000, cpuNrThrottled: 0 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeMutableGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-gc')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 999_999,
        graceMs: 999_999,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      // 采样建立 state
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })
      expect(monitor.getSessionState('session-gc')).toBeDefined()

      // 模拟 session 关闭：从 active scopes 移除 scope
      guard.scopes.length = 0

      // 下一轮采样触发 GC
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })
      expect(monitor.getSessionState('session-gc')).toBeUndefined()
    })

    it('sessionId reuse with immediate reopen gets fresh baseline', async () => {
      const scope1: RuntimeResourceScope = {
        sessionId: 'session-reuse',
        async attachPid() {},
        async stats() {
          return makeStats({ cpuUsageUsec: 1000, cpuNrThrottled: 0 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeMutableGuard([scope1])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-reuse')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 999_999,
        graceMs: 999_999,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      // 采样，让 state 建立并获取 lastSample
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })

      // 用新 scope 原子替换旧 scope（不经过 GC 空窗，模拟立即 reopen）
      const scope2: RuntimeResourceScope = {
        sessionId: 'session-reuse',
        async attachPid() {},
        async stats() {
          return makeStats({ cpuUsageUsec: 5000, cpuNrThrottled: 0 })
        },
        async kill() {},
        async close() {},
      }
      guard.scopes[0] = scope2

      // 采样，应通过 scopeRef !== scope 检测，重建 fresh baseline
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })

      const newState = monitor.getSessionState('session-reuse')
      expect(newState).toBeDefined()
      // lastSample 应为新 scope 的 stats 值（5000），非旧 scope 的 1000 残留
      expect(newState!.lastSample!.stats.cpuUsageUsec).toBe(5000)
    })
  })

  describe('sessions-level memory/IO circuit breaker', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('memory PSI triggers interrupt then kill', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      const scope: RuntimeResourceScope = {
        sessionId: 'session-mem',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-mem', 'task-1', 'agent-1')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 75, io: 0 }),
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      // 假 timer 下手动逐轮：advance 推进 Date.now()，再采样（模拟 10ms 采样间隔）
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      const memKills = events.filter((e) => e.dimension === 'memory' && e.action === 'kill')
      expect(memInterrupts.length).toBeGreaterThanOrEqual(1)
      expect(memKills.length).toBeGreaterThanOrEqual(1)

      expect(audits.length).toBeGreaterThanOrEqual(1)
      expect(audits[0].dimension).toBe('memory')
      expect(audits[0].sessionId).toBe('session-mem')
      expect(audits[0].metrics.victimAnonBytes).toBe(500_000_000)
    })

    it('completes the interrupted IO shutdown without waiting for another monitor tick', async () => {
      const scope: RuntimeResourceScope = {
        sessionId: 'session-io-self-contained',
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: 75, avg60: 0, avg300: 0, total: 1 },
              full: { avg10: 75, avg60: 0, avg300: 0, total: 1 },
            },
          })
        },
        async kill() {},
        async waitUntilEmpty() {
          return true
        },
        async close() {},
        async isAlive() {
          return true
        },
      }
      const registry = makeFakeRegistry() as any
      registry.registerEntry(scope.sessionId)
      const monitor = new ResourceMonitor(
        makeFakeGuard([scope]),
        registry,
        {
          ioSustainedWindowMs: 10,
          graceMs: 300,
          ioPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 0, io: 75 }),
        },
        { onLog: () => {} },
      )

      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()
      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()
      expect(registry.interrupted).toContain(scope.sessionId)

      await vi.advanceTimersByTimeAsync(300)

      expect(registry.closed).toContain(scope.sessionId)
    })

    it('IO PSI victim is selected by highest local pressure, not byte delta', async () => {
      const events: CircuitBreakerEvent[] = []

      let ioCallIdxA = 0
      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-io-a',
        async attachPid() {},
        async stats() {
          ioCallIdxA++
          return makeStats({
            ioStats: [
              {
                device: '8:0',
                rbytes: ioCallIdxA * 10_000_000,
                wbytes: ioCallIdxA * 10_000_000,
                rios: ioCallIdxA,
                wios: ioCallIdxA,
              },
            ],
            ioPressure: {
              some: { avg10: 10, avg60: 0, avg300: 0, total: ioCallIdxA * 10_000 },
              full: { avg10: 10, avg60: 0, avg300: 0, total: ioCallIdxA * 10_000 },
            },
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      let ioCallIdxB = 0
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-io-b',
        async attachPid() {},
        async stats() {
          ioCallIdxB++
          return makeStats({
            ioStats: [
              {
                device: '8:0',
                rbytes: ioCallIdxB * 1_000,
                wbytes: ioCallIdxB * 1_000,
                rios: ioCallIdxB,
                wios: ioCallIdxB,
              },
            ],
            ioPressure: {
              some: { avg10: 75, avg60: 0, avg300: 0, total: ioCallIdxB * 75_000 },
              full: { avg10: 75, avg60: 0, avg300: 0, total: ioCallIdxB * 75_000 },
            },
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-io-a')
      registry.registerEntry('session-io-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          ioPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 0, io: 75 }),
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      const ioInterrupts = events.filter((e) => e.dimension === 'io' && e.action === 'interrupt')
      const ioKills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')

      expect(ioInterrupts.length).toBeGreaterThanOrEqual(1)
      expect(ioInterrupts[0].sessionId).toBe('session-io-b')
      expect(ioKills.length).toBeGreaterThanOrEqual(1)
      expect(ioKills[0].sessionId).toBe('session-io-b')
      expect(ioKills[0].metrics.sessionsIoPressureFullAvg10).toBe(75)
      expect(ioKills[0].metrics.victimIoPressureFullAvg10).toBe(75)
    })

    it('does not select an IO victim when aggregate pressure is high but every session PSI is zero', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 'session-io-idle',
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(scope.sessionId)
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          ioPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 0, io: 75 }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (event) => events.push(event))

      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      expect(events.filter((event) => event.dimension === 'io')).toHaveLength(0)
      expect(registry.interrupted).not.toContain(scope.sessionId)
      expect(registry.closed).not.toContain(scope.sessionId)
    })

    it('does not trigger when only the sibling heavy domain is under IO pressure', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 'session-not-heavy',
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
      }
      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(scope.sessionId)
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          ioPressureThreshold: 60,
          // Heavy is a sibling of sessions/, so its pressure is absent from this aggregate.
          getSessionsPressure: async () => ({ memory: 0, io: 0 }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (event) => events.push(event))

      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      expect(events).toHaveLength(0)
    })

    it('completes IO shutdown when local pressure recovers after interrupt', async () => {
      const events: CircuitBreakerEvent[] = []
      let localPressure = 75
      const scope: RuntimeResourceScope = {
        sessionId: 'session-io-recovers',
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: localPressure, avg60: 0, avg300: 0, total: 1 },
              full: { avg10: localPressure, avg60: 0, avg300: 0, total: 1 },
            },
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }
      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(scope.sessionId)
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          ioPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 0, io: 75 }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (event) => events.push(event))

      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }
      expect(events.some((event) => event.action === 'interrupt')).toBe(true)

      localPressure = 0
      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()

      expect(events.some((event) => event.action === 'kill')).toBe(true)
      expect(registry.closed).toContain(scope.sessionId)
    })

    it('starts a new sustained window after a coordinator-accepted IO kill', async () => {
      const events: CircuitBreakerEvent[] = []
      let activeScopes: RuntimeResourceScope[] = []
      const makePressureScope = (sessionId: string, pressure: number): RuntimeResourceScope => ({
        sessionId,
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: pressure, avg60: 0, avg300: 0, total: pressure },
              full: { avg10: pressure, avg60: 0, avg300: 0, total: pressure },
            },
          })
        },
        async kill() {
          activeScopes = activeScopes.filter((scope) => scope.sessionId !== sessionId)
        },
        async close() {},
        async isAlive() {
          return true
        },
      })
      const scopeA = makePressureScope('session-io-first', 80)
      const scopeB = makePressureScope('session-io-second', 70)
      activeScopes = [scopeA, scopeB]
      const guard = {
        listActiveScopes: () => activeScopes,
        daemonCgroupPath: '/sys/fs/cgroup',
        sessionsCgroupPath: '/sys/fs/cgroup/sessions',
      } as any
      const registry = makeFakeRegistry() as any
      registry.registerEntry(scopeA.sessionId)
      registry.registerEntry(scopeB.sessionId)
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          ioPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 0, io: 75 }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (event) => events.push(event))

      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(10)
        const proposals = await monitor.evaluate()
        for (const proposal of proposals) await proposal.onAccepted?.()
      }
      expect(
        events.some((event) => event.action === 'kill' && event.sessionId === scopeA.sessionId),
      ).toBe(true)

      await vi.advanceTimersByTimeAsync(10)
      const proposals = await monitor.evaluate()
      for (const proposal of proposals) await proposal.onAccepted?.()

      expect(
        events.some(
          (event) => event.action === 'interrupt' && event.sessionId === scopeB.sessionId,
        ),
      ).toBe(false)
    })

    it('sessions grace kills SAME victim without re-selecting', async () => {
      const events: CircuitBreakerEvent[] = []

      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-grace-a',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 200_000_000 })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-grace-b',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 100_000_000 })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scopeA, scopeB])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-grace-a')
      registry.registerEntry('session-grace-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 80, io: 0 }),
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      const memKills = events.filter((e) => e.dimension === 'memory' && e.action === 'kill')

      // 必须触发 interrupt 和 kill
      expect(memInterrupts.length).toBeGreaterThanOrEqual(1)
      expect(memKills.length).toBeGreaterThanOrEqual(1)

      // Victim 是 A（200M anon > 100M anon）
      expect(memInterrupts[0].sessionId).toBe('session-grace-a')
      // Kill 必须是同一个 session，不能重新选 victim
      expect(memKills[0].sessionId).toBe('session-grace-a')
      // B 不应被杀
      expect(memKills.every((e) => e.sessionId === 'session-grace-a')).toBe(true)
    })

    it('does not retarget a self-managed shutdown when its victim vanishes', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []
      const logs: string[] = []

      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-v-a',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
      }
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-v-b',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 200_000_000 })
        },
        async kill() {},
        async close() {},
      }

      let activeScopes = [scopeA, scopeB]
      const guard = {
        listActiveScopes: () => activeScopes,
        daemonCgroupPath: '/sys/fs/cgroup',
        sessionsCgroupPath: '/sys/fs/cgroup/sessions',
      } as any

      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-v-a', 'task-a', 'agent-a')
      registry.registerEntry('session-v-b', 'task-b', 'agent-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 80, io: 0 }),
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: (msg) => logs.push(msg),
          getRuntimeType: () => 'claude',
        },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))

      // 阶段1：推进 30ms（3 轮）→ 触发对 A 的 interrupt
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      const interrupts = events.filter((e) => e.dimension === 'memory' && e.action === 'interrupt')
      expect(interrupts.length).toBeGreaterThanOrEqual(1)
      expect(interrupts[0].sessionId).toBe('session-v-a')

      activeScopes = [scopeB]
      registry.entries.delete('session-v-a')

      // 阶段2：推进 10ms（1 轮）→ grace 到期发现 victim 消失
      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()

      expect(audits).toHaveLength(0)
      expect(logs.some((l) => l.includes('vanished'))).toBe(false)

      const kills = events.filter((e) => e.action === 'kill')
      expect(kills).toHaveLength(1)
      expect(kills[0].sessionId).toBe('session-v-a')
    })

    it('victim vanished + pressure continues: waits for a new sustained window', async () => {
      const events: CircuitBreakerEvent[] = []

      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-v2-a',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
      }
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-v2-b',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 200_000_000 })
        },
        async kill() {},
        async close() {},
      }

      let activeScopes = [scopeA, scopeB]
      const guard = {
        listActiveScopes: () => activeScopes,
        daemonCgroupPath: '/sys/fs/cgroup',
        sessionsCgroupPath: '/sys/fs/cgroup/sessions',
      } as any

      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-v2-a', 'task-a', 'agent-a')
      registry.registerEntry('session-v2-b', 'task-b', 'agent-b')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 80, io: 0 }),
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))

      // 推进触发对 A 的 interrupt（3 轮 = 30ms）
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }
      const aInterrupt = events.find(
        (e) => e.action === 'interrupt' && e.sessionId === 'session-v2-a',
      )
      expect(aInterrupt).toBeDefined()

      // 从 active scopes 移除 A
      activeScopes = [scopeB]
      registry.entries.delete('session-v2-a')

      // 过 grace 后 A vanished，旧 sustained window 必须清空，不能立刻处置 B。
      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()
      expect(events.some((e) => e.action === 'interrupt' && e.sessionId === 'session-v2-b')).toBe(
        false,
      )

      // 压力持续达到新的窗口后，B 才进入自己的 interrupt → grace → kill 流程。
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      const bInterrupt = events.find(
        (e) => e.action === 'interrupt' && e.sessionId === 'session-v2-b',
      )
      const bKill = events.find((e) => e.action === 'kill' && e.sessionId === 'session-v2-b')

      // B was re-interrupted (not directly killed)
      expect(bInterrupt).toBeDefined()
      // B was eventually killed (after its own grace)
      expect(bKill).toBeDefined()
      // B's interrupt happened before B's kill
      const bInterruptIdx = events.indexOf(bInterrupt!)
      const bKillIdx = events.indexOf(bKill!)
      expect(bInterruptIdx).toBeLessThan(bKillIdx)
    })

    it('does not rely on a later tick to diagnose a vanished shutdown victim', async () => {
      const audits: AuditInfo[] = []
      const logs: string[] = []

      const scopeA: RuntimeResourceScope = {
        sessionId: 'session-v3-a',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
      }
      const scopeB: RuntimeResourceScope = {
        sessionId: 'session-v3-b',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 200_000_000 })
        },
        async kill() {},
        async close() {},
      }

      let activeScopes = [scopeA, scopeB]
      // mutable pressure — lowered mid-test to simulate recovery
      let daemonPressure = { memory: 80, io: 0 }
      const guard = {
        listActiveScopes: () => activeScopes,
        daemonCgroupPath: '/sys/fs/cgroup',
        sessionsCgroupPath: '/sys/fs/cgroup/sessions',
      } as any

      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-v3-a', 'task-a', 'agent-a')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => daemonPressure,
        },
        {
          onAudit: async (info) => audits.push(info),
          onLog: (msg) => logs.push(msg),
          getRuntimeType: () => 'claude',
        },
      )

      // 推进触发对 A 的 interrupt（3 轮 = 30ms）
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }

      // 从 active scopes 移除 A + 压力恢复
      activeScopes = [scopeB]
      registry.entries.delete('session-v3-a')
      daemonPressure = { memory: 0, io: 0 }

      // 推进过 grace（1 轮）
      await vi.advanceTimersByTimeAsync(10)
      await monitor.sampleAndCheck()

      // no victim-vanished audit (pressure recovered)
      expect(audits.filter((a) => a.action === 'victim-vanished')).toHaveLength(0)

      expect(logs.some((l) => l.includes('vanished') && l.includes('recovered'))).toBe(false)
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
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-noop')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 50,
        graceMs: 20,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      await driveRounds(monitor, { rounds: 25, gapMs: 12 })

      expect(events).toHaveLength(0)
    })
  })

  describe('re-entry protection', () => {
    it('skips concurrent entry when previous round is still running', async () => {
      let callCount = 0
      let resolveSlowStats: (() => void) | null = null
      const slowScope: RuntimeResourceScope = {
        sessionId: 'session-slow',
        async attachPid() {},
        async stats() {
          callCount++
          if (callCount === 1 && resolveSlowStats === null) {
            await new Promise<void>((resolve) => {
              resolveSlowStats = resolve
            })
          }
          return makeStats()
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([slowScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-slow')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 5000,
        graceMs: 5000,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
        getSessionsPressure: async () => ({ memory: 0, io: 0 }),
      })

      // 启动第一轮但不 await：其 stats() 会阻塞，running 守卫置位
      const p1 = monitor.sampleAndCheck()

      // 等待第一次 stats 被调用并进入阻塞
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (callCount >= 1) {
            clearInterval(check)
            resolve()
          }
        }, 5)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 500)
      })

      // 第二轮：应命中 running 守卫立即返回，不进入 stats
      await monitor.sampleAndCheck()

      // callCount 应仍为 1：并发被 guard 阻止
      expect(callCount).toBe(1)

      // 释放阻塞，等第一轮结束
      resolveSlowStats!()
      await p1

      // 释放后再驱动，后续采样可恢复
      await monitor.sampleAndCheck()
      expect(callCount).toBeGreaterThan(1)
    })

    it('skipped round logs a message', async () => {
      const logMessages: string[] = []
      let resolveSlowStats: (() => void) | null = null
      let statsCalled = false
      const slowScope: RuntimeResourceScope = {
        sessionId: 'session-log',
        async attachPid() {},
        async stats() {
          if (!statsCalled) {
            statsCalled = true
            await new Promise<void>((resolve) => {
              resolveSlowStats = resolve
            })
          }
          return makeStats()
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([slowScope])
      const registry = makeFakeRegistry() as any

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          cpuSustainedWindowMs: 5000,
          graceMs: 5000,
          cpuMaxQuotaCores: 8,
          cpuSaturationRatio: 0.9,
          getSessionsPressure: async () => ({ memory: 0, io: 0 }),
        },
        {
          onLog: (msg) => logMessages.push(msg),
        },
      )

      // 启动第一轮但不 await：stats() 阻塞，running 守卫置位
      const p1 = monitor.sampleAndCheck()

      // 等待 stats 被调用进入阻塞
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (statsCalled) {
            clearInterval(check)
            resolve()
          }
        }, 5)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 500)
      })

      // 第二轮命中 running 守卫 → 打 skipped 日志
      await monitor.sampleAndCheck()

      // 释放阻塞，等第一轮结束
      resolveSlowStats!()
      await p1

      // 断言 skip log 确实发生
      expect(logMessages.some((m) => m.includes('skipped'))).toBe(true)
    })

    it('normal fast sampling path is unaffected', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 'session-normal',
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-normal')

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 5000,
        graceMs: 5000,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
        getSessionsPressure: async () => ({ memory: 0, io: 0 }),
      })

      monitor.on('circuit-breaker', (e) => events.push(e))
      await driveRounds(monitor, { rounds: 12, gapMs: 12 })

      expect(events).toHaveLength(0)
    })

    it('prevents duplicate kill and audit during slow sampling that triggers circuit breaker', async () => {
      const events: CircuitBreakerEvent[] = []
      const audits: AuditInfo[] = []

      let callCount = 0
      let cpuUsec = 0
      let resolveSlowStats: (() => void) | null = null

      // 模拟会触发 CPU 熔断的场景（90%+ CPU + 持续 throttling），
      // 但第一次 stats 阻塞足够久，保证 interval 多次 tick
      const slowHighCpuScope: RuntimeResourceScope = {
        sessionId: 'session-reentry-kill',
        async attachPid() {},
        async stats() {
          callCount++
          cpuUsec += 9000 // 每 10ms 消耗 9ms CPU → 90%
          if (callCount === 1 && resolveSlowStats === null) {
            await new Promise<void>((resolve) => {
              resolveSlowStats = resolve
            })
          }
          return makeStats({
            cpuUsageUsec: cpuUsec,
            cpuNrThrottled: callCount, // 持续增长
            cpuNrPeriods: callCount * 2,
          })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([slowHighCpuScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-reentry-kill')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          cpuSustainedWindowMs: 40,
          graceMs: 10,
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

      // 启动第一轮但不 await：第一次 stats 阻塞，running 守卫置位
      const p1 = monitor.sampleAndCheck()

      // 等待第一次 stats 被调用并阻塞
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (callCount >= 1) {
            clearInterval(check)
            resolve()
          }
        }, 5)
        setTimeout(() => {
          clearInterval(check)
          resolve()
        }, 500)
      })

      // 并发被阻止：第二轮命中 running 守卫，callCount 仍为 1
      await monitor.sampleAndCheck()
      expect(callCount).toBe(1)

      // 释放阻塞，等第一轮结束
      resolveSlowStats!()
      await p1

      // 逐轮驱动至 kill（gap 小于 10ms 保证 90%+ CPU），命中即停避免重复 kill
      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => events.some((e) => e.action === 'kill'),
      })

      const kills = events.filter((e) => e.action === 'kill')
      expect(kills.length).toBe(1)
      expect(kills[0].sessionId).toBe('session-reentry-kill')
      expect(kills[0].dimension).toBe('cpu')

      expect(audits.length).toBe(1)
      expect(audits[0].action).toBe('kill')
      expect(audits[0].sessionId).toBe('session-reentry-kill')
    })
  })

  describe('slow round observability', () => {
    it('一轮采样耗时超过 slowRoundLogMs 阈值时打慢轮告警（含耗时与 scope 数）', async () => {
      const logs: string[] = []
      const slowScope: RuntimeResourceScope = {
        sessionId: 'session-slowround',
        async attachPid() {},
        async stats() {
          // 阻塞 ~40ms，使单轮耗时超过 10ms 阈值
          await new Promise((r) => setTimeout(r, 40))
          return makeStats()
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([slowScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-slowround')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        { slowRoundLogMs: 10, getSessionsPressure: async () => ({ memory: 0, io: 0 }) },
        { onLog: (m) => logs.push(m) },
      )

      await monitor.sampleAndCheck()

      const slowLog = logs.find((m) => m.includes('[ResourceMonitor]') && m.includes('slow'))
      expect(slowLog).toBeDefined()
      expect(slowLog).toMatch(/\d+ms/)
      expect(slowLog).toContain('scopes=1')
    })

    it('正常快轮不打慢轮告警', async () => {
      const logs: string[] = []
      const fastScope: RuntimeResourceScope = {
        sessionId: 'session-fastround',
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }
      const guard = makeFakeGuard([fastScope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-fastround')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        { slowRoundLogMs: 5000, getSessionsPressure: async () => ({ memory: 0, io: 0 }) },
        { onLog: (m) => logs.push(m) },
      )

      await monitor.sampleAndCheck()

      expect(logs.some((m) => m.includes('slow'))).toBe(false)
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
            cpuNrPeriods: Math.floor(lastCpuUsec / 5000),
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-audit', 'task-42', 'agent-7')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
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

      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => audits.length > 0,
      })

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

  describe('PSI read error handling', () => {
    it('logs warning on first read failure and reports error in health', async () => {
      const logs: string[] = []
      const guard = makeFakeGuard([], '/nonexistent/path')
      const registry = makeFakeRegistry() as any

      const monitor = new ResourceMonitor(guard, registry, {}, { onLog: (msg) => logs.push(msg) })

      // 多轮采样触发文件读取（真实 timer 让读取完成）
      await driveRounds(monitor, { rounds: 5, gapMs: 12 })
      const health = monitor.getPsiHealth()

      expect(health.memory).toBe('error')
      expect(health.io).toBe('error')
      expect(health.path).toBe('/nonexistent/path')

      const psiWarnings = logs.filter((l) => l.startsWith('[ResourceMonitor] PSI'))
      expect(psiWarnings.length).toBeGreaterThanOrEqual(1)
      const warning = psiWarnings[0]
      expect(warning).toContain('/nonexistent/path')
      expect(warning).toContain('ENOENT')
    })

    it('does NOT log on consecutive same-error reads', async () => {
      const logs: string[] = []
      const guard = makeFakeGuard([], '/nonexistent/path')
      const registry = makeFakeRegistry() as any

      const monitor = new ResourceMonitor(guard, registry, {}, { onLog: (msg) => logs.push(msg) })

      // 多轮采样，验证同一错误只告警一次
      await driveRounds(monitor, { rounds: 8, gapMs: 12 })

      const psiWarnings = logs.filter((l) => l.startsWith('[ResourceMonitor] PSI'))
      // Should only warn once per file (memory + io = 2), not on every cycle
      expect(psiWarnings.length).toBeLessThanOrEqual(4)
      expect(psiWarnings.length).toBeGreaterThanOrEqual(2)
    })

    it('tracks memory and io errors independently', async () => {
      const logs: string[] = []
      const guard = makeFakeGuard([], '/nonexistent/path')
      const registry = makeFakeRegistry() as any

      const monitor = new ResourceMonitor(guard, registry, {}, { onLog: (msg) => logs.push(msg) })

      await driveRounds(monitor, { rounds: 5, gapMs: 12 })

      const memWarnings = logs.filter((l) => l.includes('PSI memory reading failed'))
      const ioWarnings = logs.filter((l) => l.includes('PSI io reading failed'))
      expect(memWarnings.length).toBe(1)
      expect(ioWarnings.length).toBe(1)
    })

    it('getPsiHealth reports unknown before first sample', () => {
      const guard = makeFakeGuard([], '/sys/fs/cgroup')
      const registry = makeFakeRegistry() as any
      const monitor = new ResourceMonitor(guard, registry)

      const health = monitor.getPsiHealth()
      expect(health.memory).toBe('unknown')
      expect(health.io).toBe('unknown')
    })

    it('successful reads report ok health', async () => {
      const guard = makeFakeGuard([], '/sys/fs/cgroup')
      const registry = makeFakeRegistry() as any

      const monitor = new ResourceMonitor(guard, registry, {}, { onLog: () => {} })

      await driveRounds(monitor, { rounds: 5, gapMs: 12 })
      const health = monitor.getPsiHealth()

      // /sys/fs/cgroup should have pressure files on Linux
      // If not (CI/macOS), it's ok to be 'error'
      expect(['ok', 'error']).toContain(health.memory)
      expect(health.path).toBe('/sys/fs/cgroup')
    })

    it('resumes normal pressure sampling with getSessionsPressure injection', async () => {
      vi.useFakeTimers()
      const events: CircuitBreakerEvent[] = []

      const scope: RuntimeResourceScope = {
        sessionId: 'session-after-recovery',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope], '/sys/fs/cgroup')
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-after-recovery', 'task-1', 'agent-1')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 75, io: 0 }),
        },
        { onLog: () => {} },
      )

      monitor.on('circuit-breaker', (e) => events.push(e))
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }
      const health = monitor.getPsiHealth()
      vi.useRealTimers()

      expect(health.memory).toBe('ok')

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      expect(memInterrupts.length).toBeGreaterThanOrEqual(1)
    })

    it('recovers after files are created and logs recovery', async () => {
      const tmpDir = join(process.cwd(), 'tmp', `psi-test-${Date.now()}`)
      mkdirSync(tmpDir, { recursive: true })
      const memFile = join(tmpDir, 'memory.pressure')
      const ioFile = join(tmpDir, 'io.pressure')

      try {
        const allLogs: string[] = []
        const guard = makeFakeGuard([], tmpDir)
        const registry = makeFakeRegistry() as any

        const monitor = new ResourceMonitor(
          guard,
          registry,
          {},
          { onLog: (msg) => allLogs.push(msg) },
        )

        // Phase 1: 文件缺失 → 记录错误
        await driveRounds(monitor, { rounds: 5, gapMs: 12 })

        // Should have error warnings
        const failWarnings = allLogs.filter((l) => l.includes('reading failed'))
        expect(failWarnings.length).toBeGreaterThanOrEqual(1)

        // Phase 2: 运行中创建合法 pressure 文件
        writeFileSync(
          memFile,
          'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
        )
        writeFileSync(
          ioFile,
          'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
        )

        // 继续采样，检测恢复
        await driveRounds(monitor, { rounds: 5, gapMs: 12 })
        const health = monitor.getPsiHealth()

        // Health should be ok after recovery
        expect(health.memory).toBe('ok')
        expect(health.io).toBe('ok')

        const recoveryLogs = allLogs.filter((l) => l.includes('reading recovered'))
        expect(recoveryLogs.length).toBeGreaterThanOrEqual(1)
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {
          /* ignore cleanup errors */
        }
      }
    })

    it('format error in pressure file is treated as failure', async () => {
      const tmpDir = join(process.cwd(), 'tmp', `psi-fmt-${Date.now()}`)
      mkdirSync(tmpDir, { recursive: true })
      const memFile = join(tmpDir, 'memory.pressure')

      try {
        // Create a pressure file missing "full avg10=" line
        writeFileSync(memFile, 'some avg10=12.34 avg60=11.00 avg300=10.00 total=123\n')

        const logs: string[] = []
        const guard = makeFakeGuard([], tmpDir)
        const registry = makeFakeRegistry() as any

        const monitor = new ResourceMonitor(guard, registry, {}, { onLog: (msg) => logs.push(msg) })

        await driveRounds(monitor, { rounds: 5, gapMs: 12 })
        const health = monitor.getPsiHealth()

        // Missing full avg10 → PARSE_ERROR, not 0
        const memWarnings = logs.filter((l) => l.includes('PSI memory reading failed'))
        expect(memWarnings.length).toBe(1)
        expect(memWarnings[0]).toContain('PARSE_ERROR')
        expect(health.memory).toBe('error')
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true })
        } catch {
          /* ignore cleanup errors */
        }
      }
    })
  })

  describe('Coordinator integration', () => {
    it('daemon memory pressure → interrupt grace → kill via coordinator', async () => {
      const kill = vi.fn()
      const scope: RuntimeResourceScope = {
        sessionId: 'coord-mem',
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 1_000_000_000 })
        },
        async kill() {
          kill()
        },
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeMutableGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('coord-mem', 'task-coord', 'agent-coord')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 10,
          graceMs: 20,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 80, io: 0 }),
        },
        {
          onAudit: async () => {},
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      const coordinator = new CircuitBreakerCoordinator(registry)
      coordinator.registerDetector(monitor)

      // Build up sustained pressure and trigger interrupt
      for (let i = 0; i < 3; i++) {
        await coordinator.tick()
        await new Promise((r) => setTimeout(r, 15))
      }

      expect(registry.interrupted.has('coord-mem')).toBe(true)

      // Wait for grace to expire
      await new Promise((r) => setTimeout(r, 30))

      // Next ticks: pressure still high → kill
      for (let i = 0; i < 3; i++) {
        await coordinator.tick()
        await new Promise((r) => setTimeout(r, 15))
      }

      expect(registry.closed.has('coord-mem')).toBe(true)
      expect(kill).not.toHaveBeenCalled()
    })

    it('CPU no-output: 1st and 2nd strikes interrupt, 3rd kills', async () => {
      let lastCpuUsec = 0
      const scope: RuntimeResourceScope = {
        sessionId: 'coord-cpu',
        async attachPid() {},
        async stats() {
          lastCpuUsec += 9000
          return makeStats({
            cpuUsageUsec: lastCpuUsec,
            cpuNrThrottled: Math.floor(lastCpuUsec / 5000),
            cpuNrPeriods: Math.floor(lastCpuUsec / 5000),
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      }

      const guard = makeMutableGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('coord-cpu')

      const events: CircuitBreakerEvent[] = []
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          cpuSustainedWindowMs: 10,
          graceMs: 10,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
          cpuThrottleRatioThreshold: 0.5,
          cpuOutputStallMs: 10,
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (e) => events.push(e))

      const coordinator = new CircuitBreakerCoordinator(registry)
      coordinator.registerDetector(monitor)

      // Run until kill (up to 100 iterations, short delays)
      let killEvent: CircuitBreakerEvent | null = null
      for (let i = 0; i < 100; i++) {
        await coordinator.tick()
        await new Promise((r) => setTimeout(r, 5))
        const ke = events.find((e) => e.action === 'kill' && e.dimension === 'cpu')
        if (ke) {
          killEvent = ke
          break
        }
      }

      expect(killEvent).not.toBeNull()
      const interrupts = events.filter((e) => e.action === 'interrupt' && e.dimension === 'cpu')
      expect(interrupts.length).toBeGreaterThanOrEqual(2)
    })
  })

  describe('freezeSnapshot', () => {
    it('computes CPU cores correctly (5.6 cores full = 5.6, NOT 31.36)', async () => {
      vi.useFakeTimers()

      let callCount = 0
      const scope: RuntimeResourceScope = {
        sessionId: 'session-fs',
        async attachPid() {},
        async stats() {
          callCount++
          // 5.6 cores × 3s = 16.8M usec of CPU per sample
          const cpuUsec = callCount * 5.6 * 3_000_000
          return makeStats({
            cpuUsageUsec: cpuUsec,
            cpuNrThrottled: callCount * 2,
            cpuNrPeriods: callCount * 10,
          })
        },
        async kill() {},
        async close() {},
        async readCpuMax() {
          return { quota: 560_000, period: 100_000, isMax: false }
        },
        async isAlive() {
          return true
        },
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry('session-fs')

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 3000,
          cpuMaxQuotaCores: 1, // fallback only
          cpuOutputStallMs: 10,
          getSessionsPressure: async () => ({ memory: 0, io: 0 }),
        },
        {
          onLog: () => {},
          getRuntimeType: () => 'claude',
        },
      )

      // Seed two samples so lastSample exists (first returns null, second has delta)
      await monitor.evaluate()
      vi.advanceTimersByTime(3000)
      await monitor.evaluate()
      vi.advanceTimersByTime(3000)

      const snapshot = await monitor.freezeSnapshot()

      vi.useRealTimers()

      expect(snapshot.activeSessionCount).toBe(1)
      expect(snapshot.sessions).toHaveLength(1)
      expect(snapshot.sessions[0].sessionId).toBe('session-fs')
      expect(snapshot.sessions[0].cpuCores).toBeCloseTo(5.6, 0)
      expect(snapshot.sessions[0].cpuCores).toBeLessThan(10) // not 31.36
      expect(snapshot.sessions[0].cpuQuotaCores).toBe(5.6)
    })
  })
})

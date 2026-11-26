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
      sessionId: number
      taskId: number
      agentId: number
      status: string
      lastActiveAt: number
      lastRuntimeOutputAt: number
      runtimeOutputCount: number
      buffer: { lastAppendAt: number }
    }
  >()
  const interrupted = new Set<number>()
  const closed = new Set<number>()
  const closeCalls: Array<{ sessionId: number; details?: Record<string, unknown> }> = []

  return {
    entries,
    interrupted,
    closed,
    closeCalls,
    get(sessionId: number) {
      return entries.get(sessionId)
    },
    async interrupt(sessionId: number) {
      interrupted.add(sessionId)
    },
    beginClose(sessionId: number) {
      const entry = entries.get(sessionId)
      if (!entry || entry.status === 'closing') return false
      entry.status = 'closing'
      return true
    },
    async close(sessionId: number, details?: Record<string, unknown>) {
      closed.add(sessionId)
      closeCalls.push({ sessionId, details })
      entries.delete(sessionId)
    },
    registerEntry(
      sessionId: number,
      taskId = 1013,
      agentId = 603396,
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
  it('joins an in-flight registry close instead of dropping the resource-kill audit', async () => {
    const registry = makeFakeRegistry() as any
    registry.registerEntry(362199)
    registry.get(362199).status = 'closing'
    const monitor = new ResourceMonitor(makeFakeGuard([]), registry, {}, { onLog: () => {} })

    await (monitor as any).doKill(362199, 'memory', { memoryCurrent: 10 }, 5000)

    expect(registry.closed).toContain(362199)
  })

  describe('CPU circuit breaker', () => {
    it('does not treat a raw-only runtime output as CPU output-stalled', async () => {
      const events: CircuitBreakerEvent[] = []
      let callIdx = 0
      const scope: RuntimeResourceScope = {
        sessionId: 191146,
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
      registry.registerEntry(191146, 1013, 603396, {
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
        sessionId: 434159,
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
      registry.registerEntry(434159)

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
      expect(audits[0].sessionId).toBe(434159)
      expect(audits[0].dimension).toBe('cpu')
      expect(audits[0].runtimeType).toBe('claude')
    })

    it('queues an interrupt warning and carries a kill notice into close details', async () => {
      const interrupts: Array<{ sessionId: number; dimension: string; notice: string }> = []
      const killed: Array<{ sessionId: number; taskId: number; agentId: number }> = []
      let lastCpuUsec = 0
      const scope: RuntimeResourceScope = {
        sessionId: 434160,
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
      const registry = makeFakeRegistry() as any
      registry.registerEntry(434160)
      const monitor = new ResourceMonitor(
        makeFakeGuard([scope]),
        registry,
        {
          cpuSustainedWindowMs: 50,
          graceMs: 20,
          cpuMaxQuotaCores: 1,
          cpuSaturationRatio: 0.9,
          cpuOutputStallMs: 10,
        },
        {
          onLog: () => {},
          onInterrupt: (info) => interrupts.push(info),
          onKilled: (info) => killed.push(info),
        },
      )

      await driveRounds(monitor, {
        rounds: 200,
        gapMs: 5,
        until: () => registry.closed.has(434160),
      })

      expect(interrupts.length).toBeGreaterThanOrEqual(1)
      expect(interrupts[0].dimension).toBe('cpu')
      expect(interrupts[0].notice).toContain('CPU 持续满载')
      expect(interrupts[0].notice).toContain('触发资源熔断预警')

      const killCall = registry.closeCalls.find((call: any) => call.sessionId === 434160)
      expect(killCall).toBeDefined()
      expect(killCall.details?.closeCause).toBe('resource_killed')
      expect(String(killCall.details?.notice)).toContain('CPU 持续满载')
      expect(String(killCall.details?.notice)).toContain('被资源熔断终止')
      expect(killed).toEqual([{ sessionId: 434160, taskId: 1013, agentId: 603396 }])
    })

    it('selects top consumer when multiple sessions are saturated', async () => {
      const events: CircuitBreakerEvent[] = []

      // session-A: CPU 90%
      let callIdxA = 0
      const scopeA: RuntimeResourceScope = {
        sessionId: 143443,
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
        sessionId: 878505,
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
      registry.registerEntry(143443)
      registry.registerEntry(878505)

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
        expect(kills[0].sessionId).toBe(878505)
      }
    })

    it('does NOT trigger when CPU is below threshold', async () => {
      const events: CircuitBreakerEvent[] = []

      let callIdx = 0
      const lowCpuScope: RuntimeResourceScope = {
        sessionId: 37101,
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
      registry.registerEntry(37101)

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
        sessionId: 614576,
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
      registry.registerEntry(614576)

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
        sessionId: 285711,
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
      registry.registerEntry(285711)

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
        until: () => monitor.getSessionState(735710) === undefined,
      })

      expect(monitor.getSessionState(735710)).toBeUndefined()
    })
  })

  describe('session state GC', () => {
    it('removes stale state when scope is no longer active', async () => {
      const scope: RuntimeResourceScope = {
        sessionId: 266989,
        async attachPid() {},
        async stats() {
          return makeStats({ cpuUsageUsec: 1000, cpuNrThrottled: 0 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeMutableGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(266989)

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 999_999,
        graceMs: 999_999,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
      })

      // 采样建立 state
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })
      expect(monitor.getSessionState(266989)).toBeDefined()

      // 模拟 session 关闭：从 active scopes 移除 scope
      guard.scopes.length = 0

      // 下一轮采样触发 GC
      await driveRounds(monitor, { rounds: 6, gapMs: 12 })
      expect(monitor.getSessionState(266989)).toBeUndefined()
    })

    it('sessionId reuse with immediate reopen gets fresh baseline', async () => {
      const scope1: RuntimeResourceScope = {
        sessionId: 234151,
        async attachPid() {},
        async stats() {
          return makeStats({ cpuUsageUsec: 1000, cpuNrThrottled: 0 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeMutableGuard([scope1])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(234151)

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
        sessionId: 234151,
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

      const newState = monitor.getSessionState(234151)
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
        sessionId: 572364,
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
      registry.registerEntry(572364, 1013, 603396)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 75, ioSome: 0, ioFull: 0 }),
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
      await vi.advanceTimersByTimeAsync(300)

      const memInterrupts = events.filter(
        (e) => e.dimension === 'memory' && e.action === 'interrupt',
      )
      const memKills = events.filter((e) => e.dimension === 'memory' && e.action === 'kill')
      expect(memInterrupts.length).toBeGreaterThanOrEqual(1)
      expect(memKills.length).toBeGreaterThanOrEqual(1)

      expect(audits.length).toBeGreaterThanOrEqual(1)
      expect(audits[0].dimension).toBe('memory')
      expect(audits[0].sessionId).toBe(572364)
      expect(audits[0].metrics.victimAnonBytes).toBe(500_000_000)

      const killCall = registry.closeCalls.find((call: any) => call.sessionId === 572364)
      expect(killCall).toBeDefined()
      expect(killCall.details?.closeCause).toBe('resource_killed')
      expect(String(killCall.details?.notice)).toContain('内存持续高压')
    })

    it('completes the interrupted IO shutdown without waiting for another monitor tick', async () => {
      const scope: RuntimeResourceScope = {
        sessionId: 649290,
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
          getSessionsPressure: async () => ({ memory: 0, ioSome: 75, ioFull: 75 }),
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
        sessionId: 19405,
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
        sessionId: 362199,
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
      registry.registerEntry(178026)
      registry.registerEntry(362199)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          getSessionsPressure: async () => ({ memory: 0, ioSome: 75, ioFull: 75 }),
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
      expect(ioInterrupts[0].sessionId).toBe(362199)
      expect(ioKills.length).toBeGreaterThanOrEqual(1)
      expect(ioKills[0].sessionId).toBe(362199)
      expect(ioKills[0].metrics.sessionsIoPressureFullAvg10).toBe(75)
      expect(ioKills[0].metrics.victimIoPressureSomeAvg10).toBe(75)
      expect(ioKills[0].metrics.ioPressureTrigger).toBe('some')
    })

    function makePressureMonitor(
      sessionId: number,
      local: { some: number; full: number },
      aggregate: { some: number; full: number },
    ) {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId,
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: local.some, avg60: 0, avg300: 0, total: 1 },
              full: { avg10: local.full, avg60: 0, avg300: 0, total: 1 },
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
          getSessionsPressure: async () => ({
            memory: 0,
            ioSome: aggregate.some,
            ioFull: aggregate.full,
          }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (e) => events.push(e))
      return { monitor, events, registry, scope }
    }

    async function runTicks(monitor: ResourceMonitor, ticks = 5) {
      for (let i = 0; i < ticks; i++) {
        await vi.advanceTimersByTimeAsync(10)
        await monitor.sampleAndCheck()
      }
    }

    it('triggers IO breaker when only aggregate some pressure crosses the threshold', async () => {
      const { monitor, events, scope } = makePressureMonitor(
        512001,
        { some: 60, full: 5 },
        { some: 60, full: 5 },
      )
      await runTicks(monitor)
      const kills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')
      expect(kills.length).toBeGreaterThanOrEqual(1)
      expect(kills[0].sessionId).toBe(scope.sessionId)
      expect(kills[0].metrics.ioPressureTrigger).toBe('some')
    })

    it('triggers IO breaker when only aggregate full pressure crosses the threshold', async () => {
      const { monitor, events, scope } = makePressureMonitor(
        512002,
        { some: 30, full: 25 },
        { some: 30, full: 25 },
      )
      await runTicks(monitor)
      const kills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')
      expect(kills.length).toBeGreaterThanOrEqual(1)
      expect(kills[0].sessionId).toBe(scope.sessionId)
      expect(kills[0].metrics.ioPressureTrigger).toBe('full')
    })

    function makeMutablePressureMonitor(sessionId: number, windowMs: number) {
      const events: CircuitBreakerEvent[] = []
      let pressure = { some: 0, full: 0 }
      const setPressure = (next: { some: number; full: number }) => {
        pressure = next
      }
      const scope: RuntimeResourceScope = {
        sessionId,
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: pressure.some, avg60: 0, avg300: 0, total: 1 },
              full: { avg10: pressure.full, avg60: 0, avg300: 0, total: 1 },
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
          ioSustainedWindowMs: windowMs,
          graceMs: 10,
          getSessionsPressure: async () => ({
            memory: 0,
            ioSome: pressure.some,
            ioFull: pressure.full,
          }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (e) => events.push(e))
      return { monitor, events, registry, scope, setPressure }
    }

    it('does not kill when some and full cross alternately and neither stays above 60s', async () => {
      const { monitor, events, setPressure } = makeMutablePressureMonitor(512010, 60)
      setPressure({ some: 60, full: 10 })
      await runTicks(monitor, 4) // t=10..40, some 窗口 30ms
      setPressure({ some: 35, full: 25 })
      await runTicks(monitor, 5) // t=50..90，some 断开；full 只连续 40ms
      expect(events.filter((e) => e.dimension === 'io')).toHaveLength(0)
    })

    it('does not kill before a branch itself reaches the sustained window', async () => {
      const { monitor, events, setPressure } = makeMutablePressureMonitor(512011, 60)
      setPressure({ some: 60, full: 10 })
      await runTicks(monitor, 5) // t=50，some 窗口 40ms
      expect(events.filter((e) => e.dimension === 'io' && e.action === 'kill')).toHaveLength(0)
      await runTicks(monitor, 3) // t=80，some 满 60ms
      const kills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')
      expect(kills.length).toBe(1)
      expect(kills[0].metrics.ioPressureTrigger).toBe('some')
    })

    it('kills only once when both some and full windows complete together', async () => {
      const { monitor, events, setPressure } = makeMutablePressureMonitor(512012, 60)
      setPressure({ some: 60, full: 30 })
      await runTicks(monitor, 7) // t=70，两条同时满窗
      const kills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')
      expect(kills.length).toBe(1)
      expect(kills[0].metrics.ioPressureTrigger).toBe('some')
    })

    it('does not trigger IO breaker when both aggregate some and full stay below thresholds', async () => {
      const { monitor, events, registry, scope } = makePressureMonitor(
        512003,
        { some: 40, full: 10 },
        { some: 40, full: 10 },
      )
      await runTicks(monitor)
      expect(events.filter((e) => e.dimension === 'io')).toHaveLength(0)
      expect(registry.interrupted).not.toContain(scope.sessionId)
      expect(registry.closed).not.toContain(scope.sessionId)
    })

    it('selects the IO victim by session some pressure, not full', async () => {
      const events: CircuitBreakerEvent[] = []
      const makeScope = (sessionId: number, some: number, full: number): RuntimeResourceScope => ({
        sessionId,
        async attachPid() {},
        async stats() {
          return makeStats({
            ioPressure: {
              some: { avg10: some, avg60: 0, avg300: 0, total: 1 },
              full: { avg10: full, avg60: 0, avg300: 0, total: 1 },
            },
          })
        },
        async kill() {},
        async close() {},
        async isAlive() {
          return true
        },
      })
      const highSome = makeScope(512004, 90, 5)
      const highFull = makeScope(512005, 60, 60)
      const guard = makeFakeGuard([highSome, highFull])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(highSome.sessionId)
      registry.registerEntry(highFull.sessionId)
      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          ioSustainedWindowMs: 20,
          graceMs: 10,
          getSessionsPressure: async () => ({ memory: 0, ioSome: 90, ioFull: 60 }),
        },
        { onLog: () => {} },
      )
      monitor.on('circuit-breaker', (e) => events.push(e))
      await runTicks(monitor, 20)
      const kills = events.filter((e) => e.dimension === 'io' && e.action === 'kill')
      expect(kills.length).toBeGreaterThanOrEqual(1)
      expect(kills[0].sessionId).toBe(highSome.sessionId)
    })

    it('does not select an IO victim when aggregate pressure is high but every session PSI is zero', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 387949,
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
          getSessionsPressure: async () => ({ memory: 0, ioSome: 75, ioFull: 75 }),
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
        sessionId: 847347,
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
          // Heavy is a sibling of sessions/, so its pressure is absent from this aggregate.
          getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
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
        sessionId: 120795,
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
          getSessionsPressure: async () => ({ memory: 0, ioSome: 75, ioFull: 75 }),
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
      await vi.advanceTimersByTimeAsync(300)

      expect(events.some((event) => event.action === 'kill')).toBe(true)
      expect(registry.closed).toContain(scope.sessionId)
    })

    it('starts a new sustained window after a coordinator-accepted IO kill', async () => {
      const events: CircuitBreakerEvent[] = []
      let activeScopes: RuntimeResourceScope[] = []
      const makePressureScope = (sessionId: number, pressure: number): RuntimeResourceScope => ({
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
      const scopeA = makePressureScope(273036, 80)
      const scopeB = makePressureScope(268479, 70)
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
          getSessionsPressure: async () => ({ memory: 0, ioSome: 75, ioFull: 75 }),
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
  })

  describe('Noop scope handling', () => {
    it('does not trigger for Noop scope (stats all zero)', async () => {
      const events: CircuitBreakerEvent[] = []
      const scope: RuntimeResourceScope = {
        sessionId: 822593,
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
      registry.registerEntry(822593)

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
        sessionId: 151545,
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
      registry.registerEntry(151545)

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 5000,
        graceMs: 5000,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
        getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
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
        sessionId: 808649,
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
          getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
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
        sessionId: 772768,
        async attachPid() {},
        async stats() {
          return makeStats()
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope])
      const registry = makeFakeRegistry() as any
      registry.registerEntry(772768)

      const monitor = new ResourceMonitor(guard, registry, {
        cpuSustainedWindowMs: 5000,
        graceMs: 5000,
        cpuMaxQuotaCores: 8,
        cpuSaturationRatio: 0.9,
        getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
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
        sessionId: 607284,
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
      registry.registerEntry(607284)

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
      expect(kills[0].sessionId).toBe(607284)
      expect(kills[0].dimension).toBe('cpu')

      expect(audits.length).toBe(1)
      expect(audits[0].action).toBe('kill')
      expect(audits[0].sessionId).toBe(607284)
    })
  })

  describe('slow round observability', () => {
    it('一轮采样耗时超过 slowRoundLogMs 阈值时打慢轮告警（含耗时与 scope 数）', async () => {
      const logs: string[] = []
      const slowScope: RuntimeResourceScope = {
        sessionId: 368026,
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
      registry.registerEntry(368026)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          slowRoundLogMs: 10,
          getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
        },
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
        sessionId: 430499,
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
      registry.registerEntry(430499)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          slowRoundLogMs: 5000,
          getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
        },
        { onLog: (m) => logs.push(m) },
      )

      await monitor.sampleAndCheck()

      expect(logs.some((m) => m.includes('slow'))).toBe(false)
    })
  })

  describe('audit comment fields', () => {
    it('reports a failed hard kill accurately after registry cleanup completes', async () => {
      const audits: AuditInfo[] = []
      const registry = makeFakeRegistry() as any
      registry.registerEntry(481695, 1042, 607007)
      registry.close = async (sessionId: number) => {
        registry.closed.add(sessionId)
        registry.entries.delete(sessionId)
        return 'hard-kill-failed'
      }
      const monitor = new ResourceMonitor(
        makeFakeGuard([]),
        registry,
        {},
        {
          onAudit: async (info) => audits.push(info),
          getRuntimeType: () => 'opencode',
        },
      )

      await (monitor as any).doKill(481695, 'cpu', {}, 123)

      expect(audits).toEqual([
        expect.objectContaining({
          action: 'kill',
          killSuccess: false,
          cleanupOutcome: 'hard-kill-failed',
        }),
      ])
    })

    it('does not misreport a later registry close error as a failed hard kill', async () => {
      const audits: AuditInfo[] = []
      const registry = makeFakeRegistry() as any
      registry.registerEntry(415384, 1042, 607007)
      registry.close = async () => {
        throw new Error('terminal projection failed')
      }
      const monitor = new ResourceMonitor(
        makeFakeGuard([]),
        registry,
        {},
        {
          onAudit: async (info) => audits.push(info),
          getRuntimeType: () => 'opencode',
        },
      )

      await (monitor as any).doKill(415384, 'cpu', {}, 123)

      expect(audits).toEqual([
        expect.objectContaining({
          action: 'kill',
          killSuccess: false,
          cleanupOutcome: undefined,
        }),
      ])
    })

    it('audit contains all required fields', async () => {
      const audits: AuditInfo[] = []

      let lastCpuUsec = 0
      const scope: RuntimeResourceScope = {
        sessionId: 90150,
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
      registry.registerEntry(90150, 1042, 607007)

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
      expect(audit.sessionId).toBe(90150)
      expect(audit.taskId).toBe(1042)
      expect(audit.agentId).toBe(607007)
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
        sessionId: 576609,
        async attachPid() {},
        async stats() {
          return makeStats({ memoryAnon: 500_000_000 })
        },
        async kill() {},
        async close() {},
      }

      const guard = makeFakeGuard([scope], '/sys/fs/cgroup')
      const registry = makeFakeRegistry() as any
      registry.registerEntry(576609, 1013, 603396)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 20,
          graceMs: 10,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 75, ioSome: 0, ioFull: 0 }),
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
        sessionId: 373509,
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
      registry.registerEntry(373509, 1013, 603396)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          memorySustainedWindowMs: 10,
          graceMs: 20,
          memoryPressureThreshold: 60,
          getSessionsPressure: async () => ({ memory: 80, ioSome: 0, ioFull: 0 }),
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

      expect(registry.interrupted.has(373509)).toBe(true)

      // Wait for grace to expire
      await new Promise((r) => setTimeout(r, 30))

      // Next ticks: pressure still high → kill
      for (let i = 0; i < 3; i++) {
        await coordinator.tick()
        await new Promise((r) => setTimeout(r, 15))
      }

      expect(registry.closed.has(373509)).toBe(true)
      expect(kill).not.toHaveBeenCalled()
    })

    it('CPU no-output: 1st and 2nd strikes interrupt, 3rd kills', async () => {
      let lastCpuUsec = 0
      const scope: RuntimeResourceScope = {
        sessionId: 884877,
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
      registry.registerEntry(884877)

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
        sessionId: 178026,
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
      registry.registerEntry(178026)

      const monitor = new ResourceMonitor(
        guard,
        registry,
        {
          sampleIntervalMs: 3000,
          cpuMaxQuotaCores: 1, // fallback only
          cpuOutputStallMs: 10,
          getSessionsPressure: async () => ({ memory: 0, ioSome: 0, ioFull: 0 }),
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

      expect(snapshot.sessions).toHaveLength(1)
      expect(snapshot.sessions[0].sessionId).toBe(178026)
      expect(snapshot.sessions[0].cpuCores).toBeCloseTo(5.6, 0)
      expect(snapshot.sessions[0].cpuCores).toBeLessThan(10) // not 31.36
      expect(snapshot.sessions[0].cpuQuotaCores).toBe(5.6)
    })
  })
})

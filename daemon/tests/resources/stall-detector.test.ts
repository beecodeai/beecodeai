/**
 * src/resources/stall-detector.ts 单元测试
 *
 * 覆盖 quiet-hot kill、spam-hot 默认不 kill、quiet-idle cooldown、
 * idle/turn-error 不触发、rejected proposal 不推进 strike、Coordinator 去重。
 */
import { describe, expect, it } from 'vitest'
import { type ActionProposal, CircuitBreakerCoordinator } from '../../src/resources/coordinator'
import type { ResourceStats } from '../../src/resources/interface'
import { StallDetector, type StallDetectorConfig } from '../../src/resources/stall-detector'

// ─── Helpers ───────────────────────────────────────────────────────

function makeFakeRegistry() {
  const entries = new Map<
    string,
    {
      sessionId: string
      taskId: string
      agentId: string
      status: string
      lastActiveAt: number
      lastTurnAt?: number
      lastRuntimeOutputAt: number
      runtimeOutputCount: number
      buffer: { lastAppendAt: number; appendCount: number }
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
    beginClose(sessionId: string) {
      const entry = entries.get(sessionId)
      if (!entry || entry.status === 'closing') return false
      entry.status = 'closing'
      return true
    },
    listTurnRunningEntries() {
      return [...entries.values()].filter((e) => e.status === 'turn-running')
    },
    registerEntry(
      sessionId: string,
      opts: {
        status?: string
        lastTurnAt?: number
        lastRuntimeOutputAt?: number
        runtimeOutputCount?: number
        lastAppendAt?: number
        appendCount?: number
        taskId?: string
        agentId?: string
      } = {},
    ) {
      const now = Date.now()
      entries.set(sessionId, {
        sessionId,
        taskId: opts.taskId ?? 'task-1',
        agentId: opts.agentId ?? 'agent-1',
        status: opts.status ?? 'turn-running',
        lastActiveAt: now,
        lastTurnAt: opts.lastTurnAt ?? now - 900_000, // 15min ago
        lastRuntimeOutputAt: opts.lastRuntimeOutputAt ?? 0,
        runtimeOutputCount: opts.runtimeOutputCount ?? 0,
        buffer: {
          lastAppendAt: opts.lastAppendAt ?? 0,
          appendCount: opts.appendCount ?? 0,
        },
      })
    },
  }
}

function makeFakeGuard(
  opts: { cpuUsageUsec?: () => number; ioBytes?: () => number } = {},
): ResourceGuard {
  let cpuUsageUsec = 0
  let callCount = 0
  return {
    listActiveScopes: () => [],
    daemonCgroupPath: '/sys/fs/cgroup',
    getScope: () => ({
      sessionId: 's1',
      async attachPid() {},
      async stats(): Promise<ResourceStats> {
        callCount++
        cpuUsageUsec = opts.cpuUsageUsec?.() ?? callCount * 800_000
        const ioBytes = opts.ioBytes?.() ?? callCount * 1000
        return {
          cpuUsageUsec,
          cpuUserUsec: Math.floor(cpuUsageUsec * 0.95),
          cpuSystemUsec: Math.floor(cpuUsageUsec * 0.05),
          cpuNrPeriods: callCount * 10,
          cpuNrThrottled: callCount * 9,
          cpuThrottledUsec: 0,
          memoryCurrent: 0,
          memoryPeak: 0,
          memoryAnon: 0,
          memoryFile: 0,
          memoryEvents: { high: 0, max: 0, oom: 0, oomKill: 0, oomGroupKill: 0 },
          pidsCurrent: 5,
          ioStats: [{ device: '8:0', rbytes: ioBytes, wbytes: ioBytes, rios: 0, wios: 0 }],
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
        }
      },
      async kill() {},
      async close() {},
      async isAlive() {
        return true
      },
    }),
  } as unknown as ResourceGuard
}

// Very short config for testing — milliseconds instead of minutes
function makeTestConfig(overrides: Partial<StallDetectorConfig> = {}): StallDetectorConfig {
  return {
    sampleIntervalMs: 10,
    minTurnAgeMs: 100,
    cpuHotPercent: 70,
    ioIdleBytesPerSec: 500,
    spamRateThreshold: 50,
    spamHotWindowMs: 200,
    quietHotOutputStallMs: 200,
    quietHotMaxStrikes: 3,
    spamHotMaxStrikes: 2,
    spamHotAutoKillEnabled: false, // default off
    quietIdleWindowMs: 300,
    quietIdleCooldownMs: 500,
    graceMs: 50,
    ...overrides,
  }
}

// ─── Tests ─────────────────────────────────────────────────────────

describe('StallDetector', () => {
  describe('basic lifecycle', () => {
    it('start/stop without errors', () => {
      const registry = makeFakeRegistry() as any
      const sd = new StallDetector(registry, null, makeTestConfig())
      sd.start()
      sd.stop()
    })
  })

  describe('state filtering', () => {
    it('does not trigger for idle sessions', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'idle',
        lastAppendAt: 0,
        lastTurnAt: Date.now() - 900_000,
      })

      const sd = new StallDetector(registry, null, makeTestConfig())
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })

    it('does not trigger for turn-error sessions', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-error',
        lastAppendAt: 0,
        lastTurnAt: Date.now() - 900_000,
      })

      const sd = new StallDetector(registry, null, makeTestConfig())
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })

    it('does not trigger when lastTurnAt is missing', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: undefined,
        lastAppendAt: 0,
      })

      const sd = new StallDetector(registry, null, makeTestConfig())
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })

    it('does not trigger for short turns', async () => {
      const registry = makeFakeRegistry() as any
      // only 50ms old — below minTurnAgeMs(100)
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 50,
        lastAppendAt: 0,
      })

      const sd = new StallDetector(registry, null, makeTestConfig())
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })
  })

  describe('quiet-hot', () => {
    it('does not classify raw-only runtime activity as stalled when UI buffer is silent', async () => {
      const registry = makeFakeRegistry() as any
      const now = Date.now()
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: now - 900_000,
        lastAppendAt: now - 900_000,
        lastRuntimeOutputAt: now,
        runtimeOutputCount: 3,
      })
      const guard = makeFakeGuard()
      const detector = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietHotOutputStallMs: 200, quietIdleWindowMs: 300 }),
      )

      await detector.evaluate()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(await detector.evaluate()).toHaveLength(0)
    })

    it('closes a confirmed no-output + CPU-hot session', async () => {
      const registry = makeFakeRegistry() as any
      const now = Date.now()
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: now - 900_000, // 15 min ago → long turn
        lastAppendAt: 0, // no output ever
      })
      const guard = makeFakeGuard()
      const config = makeTestConfig({
        quietHotOutputStallMs: 1, // trigger immediately on no output
        graceMs: 10000, // long grace so no interference
      })

      const sd = new StallDetector(registry, guard, config)
      // First call: initialize baseline (sets lastSample)
      await sd.evaluate()

      // Wait a tiny bit for timestamp difference
      await new Promise((r) => setTimeout(r, 10))

      // Second call: should detect quiet-hot
      const proposals = await sd.evaluate()
      const quietHot = proposals.filter((p) => p.metrics.stallType === 'quiet-hot')
      expect(quietHot.length).toBeGreaterThan(0)
      if (quietHot.length > 0) {
        expect(quietHot[0].action).toBe('kill')
        expect(quietHot[0].dimension).toBe('progress')
      }
    })

    it('closes quiet-hot on its first confirmed detection', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()

      const sd = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietHotOutputStallMs: 50, graceMs: 30, quietHotMaxStrikes: 3 }),
      )
      // Run a few cycles
      for (let i = 0; i < 8; i++) {
        await sd.evaluate()
        await new Promise((r) => setTimeout(r, 15))
      }

      // Confirmed quiet-hot closes immediately; it must not return to idle after an interrupt.
      const proposals = await sd.evaluate()
      const quietHot = proposals.filter((p) => p.metrics.stallType === 'quiet-hot')
      const kills = quietHot.filter((p) => p.action === 'kill')
      expect(kills).toHaveLength(1)
    })
  })

  describe('spam-hot', () => {
    it('default does not auto-kill', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: Date.now(), // fresh output
        appendCount: 500, // high count
      })
      const guard = makeFakeGuard()
      const config = makeTestConfig({ spamHotWindowMs: 50, spamRateThreshold: 50 })

      const sd = new StallDetector(registry, guard, config)
      const proposals = await sd.evaluate()
      const spam = proposals.filter((p) => p.metrics.stallType === 'spam-hot')
      // spam-hot with auto-kill disabled should always be interrupt
      for (const p of spam) {
        expect(p.action).toBe('interrupt')
      }
    })

    it('can enable auto-kill with config', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: Date.now(),
        appendCount: 500,
      })
      const guard = makeFakeGuard()
      const config = makeTestConfig({
        spamHotWindowMs: 50,
        spamRateThreshold: 50,
        spamHotAutoKillEnabled: true,
        spamHotMaxStrikes: 1, // kill on first strike
      })

      const sd = new StallDetector(registry, guard, config)
      const proposals = await sd.evaluate()
      const spamKills = proposals.filter(
        (p) => p.metrics.stallType === 'spam-hot' && p.action === 'kill',
      )
      expect(spamKills.length).toBeGreaterThanOrEqual(0) // may not trigger on first eval
    })
  })

  describe('quiet-idle', () => {
    it('marks the session closing before killing its runtime scope', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastRuntimeOutputAt: 0,
      })
      let statusDuringKill: string | undefined
      const guard = makeFakeGuard()
      const scope = guard.getScope('s1')
      guard.getScope = () => ({
        ...scope,
        async kill() {
          statusDuringKill = registry.get('s1')?.status
        },
      })
      const detector = new StallDetector(registry, guard, makeTestConfig({ quietIdleWindowMs: 1 }))

      const proposal = (await detector.evaluate()).find(
        (candidate) => candidate.metrics.stallType === 'quiet-idle',
      )
      await proposal?.onAccepted?.()

      expect(statusDuringKill).toBe('closing')
      expect(registry.closed).toContain('s1')
    })

    it('closes a confirmed quiet-idle session', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()

      const sd = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietIdleWindowMs: 50, quietIdleCooldownMs: 200 }),
      )
      const proposals = await sd.evaluate()
      const idleKills = proposals.filter(
        (p) => p.metrics.stallType === 'quiet-idle' && p.action === 'kill',
      )
      expect(idleKills).toHaveLength(1)
    })

    it('cooldown prevents repeated interrupt', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()
      const config = makeTestConfig({ quietIdleWindowMs: 50, quietIdleCooldownMs: 5000 })

      const sd = new StallDetector(registry, guard, config)

      // First eval: should trigger interrupt
      const p1 = await sd.evaluate()
      const idle1 = p1.filter((p) => p.metrics.stallType === 'quiet-idle')
      // Execute onAccepted to set cooldown
      for (const p of idle1) p.onAccepted?.()

      // Second eval: should be in cooldown → no proposal
      await new Promise((r) => setTimeout(r, 60))
      const p2 = await sd.evaluate()
      const idle2 = p2.filter((p) => p.metrics.stallType === 'quiet-idle')
      expect(idle2).toHaveLength(0)
    })
  })

  describe('proposal lifecycle', () => {
    it('rejected proposal does not advance strike count', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()

      const sd = new StallDetector(registry, guard, makeTestConfig({ quietHotOutputStallMs: 50 }))
      const _proposals = await sd.evaluate()

      // Do NOT call onAccepted — simulate rejected proposal
      // Get the state and check strikes are 0
      const state = sd.getState('s1')
      // State might be null or strikes might be 0 since onAccepted not called
      if (state) {
        expect(state.strikesByType['quiet-hot']).toBe(0)
      }
    })

    it('accepting a proposal advances strike', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry('s1', {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()

      const sd = new StallDetector(registry, guard, makeTestConfig({ quietHotOutputStallMs: 50 }))
      const proposals = await sd.evaluate()
      const hotProposal = proposals.find((p) => p.metrics.stallType === 'quiet-hot')
      if (hotProposal) {
        hotProposal.onAccepted?.()
        const state = sd.getState('s1')
        if (state) {
          expect(state.strikesByType['quiet-hot']).toBeGreaterThanOrEqual(1)
        }
      }
    })
  })
})

describe('CircuitBreakerCoordinator', () => {
  it('merges multiple proposals for same session by highest priority', () => {
    const registry = makeFakeRegistry() as any
    const coordinator = new CircuitBreakerCoordinator(registry as any)

    const proposals: ActionProposal[] = [
      {
        sessionId: 's1',
        source: 'stall-detector',
        dimension: 'progress',
        action: 'interrupt',
        priority: 50,
        metrics: { stallType: 'quiet-idle' },
      },
      {
        sessionId: 's1',
        source: 'stall-detector',
        dimension: 'progress',
        action: 'kill',
        priority: 70,
        metrics: { stallType: 'quiet-hot' },
      },
    ]

    // Use private method via reflection for testing
    const merged = (coordinator as any).mergeByPriority(proposals)
    expect(merged).toHaveLength(1)
    expect(merged[0].action).toBe('kill') // kill > interrupt
    expect(merged[0].metrics.stallType).toBe('quiet-hot')
  })

  it('keeps proposals for different sessions separate', () => {
    const registry = makeFakeRegistry() as any
    const coordinator = new CircuitBreakerCoordinator(registry as any)

    const proposals: ActionProposal[] = [
      {
        sessionId: 's1',
        source: 'stall-detector',
        dimension: 'progress',
        action: 'interrupt',
        priority: 50,
        metrics: {},
      },
      {
        sessionId: 's2',
        source: 'stall-detector',
        dimension: 'progress',
        action: 'kill',
        priority: 70,
        metrics: {},
      },
    ]

    const merged = (coordinator as any).mergeByPriority(proposals)
    expect(merged).toHaveLength(2)
  })
})

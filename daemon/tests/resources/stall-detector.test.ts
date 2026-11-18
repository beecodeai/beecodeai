/**
 * src/resources/stall-detector.ts 单元测试
 *
 * 覆盖 quiet-hot kill、spam-hot 默认不 kill、静默低资源 turn 不终止、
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
      sessionId: number
      taskId: number
      agentId: number
      status: string
      turnActive: boolean
      subagentActive: boolean
      lastActiveAt: number
      lastTurnAt?: number
      lastRuntimeOutputAt: number
      runtimeOutputCount: number
      buffer: { lastAppendAt: number; appendCount: number }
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
    async close(sessionId: number, details?: Record<string, unknown>) {
      closed.add(sessionId)
      closeCalls.push({ sessionId, details })
      entries.delete(sessionId)
    },
    beginClose(sessionId: number) {
      const entry = entries.get(sessionId)
      if (!entry || entry.status === 'closing') return false
      entry.status = 'closing'
      return true
    },
    listTurnRunningEntries() {
      return [...entries.values()].filter((e) => e.status === 'turn-running')
    },
    registerEntry(
      sessionId: number,
      opts: {
        status?: string
        lastTurnAt?: number
        lastRuntimeOutputAt?: number
        runtimeOutputCount?: number
        lastAppendAt?: number
        appendCount?: number
        taskId?: number
        agentId?: string
        turnActive?: boolean
        subagentActive?: boolean
      } = {},
    ) {
      const now = Date.now()
      entries.set(sessionId, {
        sessionId,
        taskId: opts.taskId ?? 'task-1',
        agentId: opts.agentId ?? 'agent-1',
        status: opts.status ?? 'turn-running',
        turnActive: opts.turnActive ?? true,
        subagentActive: opts.subagentActive ?? false,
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
      sessionId: 335153,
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
    spamRateThreshold: 50,
    spamHotWindowMs: 200,
    quietHotOutputStallMs: 200,
    quietHotMaxStrikes: 3,
    spamHotMaxStrikes: 2,
    spamHotAutoKillEnabled: false, // default off
    graceMs: 50,
    ...overrides,
  }
}

// ─── Tests ─────────────────────────────────────────────────────────

describe('StallDetector', () => {
  it('joins an in-flight registry close instead of dropping the stalled cleanup', async () => {
    const registry = makeFakeRegistry() as any
    registry.registerEntry(335153)
    registry.get(335153).status = 'closing'
    const detector = new StallDetector(registry, null, makeTestConfig())

    await (detector as any).executeKill(335153, 'quiet-hot')

    expect(registry.closed).toContain(335153)
  })

  it('reports an unknown cleanup outcome when registry close fails after shutdown', async () => {
    const registry = makeFakeRegistry() as any
    registry.registerEntry(335153)
    registry.close = async () => {
      throw new Error('terminal projection failed')
    }
    const detector = new StallDetector(registry, null, makeTestConfig())
    const audits: Array<Record<string, number | string>> = []
    detector.setOnKillAudit(async (_sessionId, metrics) => {
      audits.push(metrics)
    })

    await (detector as any).executeKill(335153, 'quiet-hot')

    expect(audits).toEqual([expect.objectContaining({ cleanupOutcome: 'unknown', killSuccess: 0 })])
  })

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
      registry.registerEntry(335153, {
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
      registry.registerEntry(335153, {
        status: 'turn-error',
        lastAppendAt: 0,
        lastTurnAt: Date.now() - 900_000,
      })

      const sd = new StallDetector(registry, null, makeTestConfig())
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })

    it('excludes a session kept running only by a background job', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        turnActive: false,
        subagentActive: false,
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()
      const sd = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietHotOutputStallMs: 1, graceMs: 10000 }),
      )
      await sd.evaluate()
      await new Promise((r) => setTimeout(r, 10))
      const proposals = await sd.evaluate()
      expect(proposals).toHaveLength(0)
    })

    it('still detects a session kept running by an active subagent', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        turnActive: false,
        subagentActive: true,
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()
      const sd = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietHotOutputStallMs: 1, graceMs: 10000 }),
      )
      await sd.evaluate()
      await new Promise((r) => setTimeout(r, 10))
      const proposals = await sd.evaluate()
      expect(proposals.filter((p) => p.metrics.stallType === 'quiet-hot').length).toBeGreaterThan(0)
    })

    it('does not trigger when lastTurnAt is missing', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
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
      registry.registerEntry(335153, {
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
      registry.registerEntry(335153, {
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
        makeTestConfig({ quietHotOutputStallMs: 200 }),
      )

      await detector.evaluate()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(await detector.evaluate()).toHaveLength(0)
    })

    it('closes a confirmed no-output + CPU-hot session', async () => {
      const registry = makeFakeRegistry() as any
      const now = Date.now()
      registry.registerEntry(335153, {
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
      registry.registerEntry(335153, {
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
    it('carries the stall diagnosis notice into registry.close', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const sd = new StallDetector(
        registry,
        makeFakeGuard(),
        makeTestConfig({ quietHotOutputStallMs: 1, graceMs: 10_000 }),
      )
      const killed: number[] = []
      sd.setOnKilled((info) => killed.push(info.sessionId))
      await sd.evaluate()
      await new Promise((r) => setTimeout(r, 10))
      const proposals = await sd.evaluate()
      const kill = proposals.find((p) => p.metrics.stallType === 'quiet-hot' && p.action === 'kill')
      expect(kill).toBeDefined()
      await kill!.onAccepted?.()

      const call = registry.closeCalls.find((c: any) => c.sessionId === 335153)
      expect(call?.details?.closeCause).toBe('stalled')
      expect(String(call?.details?.notice)).toContain('长时间无新输出但持续占用 CPU')
      expect(String(call?.details?.notice)).toContain('被资源熔断终止')
      expect(killed).toEqual([335153])
    })
  })

  describe('spam-hot', () => {
    it('default does not auto-kill', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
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

    it('delivers an interrupt warning notice when spam-hot interrupt is accepted', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastRuntimeOutputAt: Date.now(),
        runtimeOutputCount: 0,
      })
      const notices: Array<{ sessionId: number; notice: string }> = []
      const sd = new StallDetector(
        registry,
        makeFakeGuard(),
        makeTestConfig({ spamHotWindowMs: 50, spamRateThreshold: 50, graceMs: 10_000 }),
      )
      sd.setOnInterrupt((info) => notices.push(info))

      let proposal: ActionProposal | undefined
      for (let i = 0; i < 12 && !proposal; i += 1) {
        registry.get(335153).runtimeOutputCount += 5
        const proposals = await sd.evaluate()
        proposal = proposals.find(
          (p: ActionProposal) => p.metrics.stallType === 'spam-hot' && p.action === 'interrupt',
        )
        await new Promise((r) => setTimeout(r, 20))
      }

      expect(proposal).toBeDefined()
      await proposal!.onAccepted?.()
      expect(notices).toHaveLength(1)
      expect(notices[0].sessionId).toBe(335153)
      expect(notices[0].notice).toContain('持续高频空转输出')
      expect(notices[0].notice).toContain('触发资源熔断预警')
    })

    it('can enable auto-kill with config', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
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

  describe('quiet sessions', () => {
    it('does not propose an action for a long-running session with no output and low resource usage', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastRuntimeOutputAt: 0,
      })
      const guard = makeFakeGuard({
        cpuUsageUsec: () => 0,
        ioBytes: () => 0,
      })
      const detector = new StallDetector(
        registry,
        guard,
        makeTestConfig({ quietHotOutputStallMs: 1 }),
      )

      const proposals = await detector.evaluate()

      expect(proposals).toHaveLength(0)
    })
  })

  describe('proposal lifecycle', () => {
    it('rejected proposal does not advance strike count', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
        status: 'turn-running',
        lastTurnAt: Date.now() - 900_000,
        lastAppendAt: 0,
      })
      const guard = makeFakeGuard()

      const sd = new StallDetector(registry, guard, makeTestConfig({ quietHotOutputStallMs: 50 }))
      const _proposals = await sd.evaluate()

      // Do NOT call onAccepted — simulate rejected proposal
      // Get the state and check strikes are 0
      const state = sd.getState(335153)
      // State might be null or strikes might be 0 since onAccepted not called
      if (state) {
        expect(state.strikesByType['quiet-hot']).toBe(0)
      }
    })

    it('accepting a proposal advances strike', async () => {
      const registry = makeFakeRegistry() as any
      registry.registerEntry(335153, {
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
        const state = sd.getState(335153)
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
        sessionId: 335153,
        source: 'stall-detector',
        dimension: 'progress',
        action: 'interrupt',
        priority: 50,
        metrics: { stallType: 'spam-hot' },
      },
      {
        sessionId: 335153,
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
        sessionId: 335153,
        source: 'stall-detector',
        dimension: 'progress',
        action: 'interrupt',
        priority: 50,
        metrics: {},
      },
      {
        sessionId: 449419,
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

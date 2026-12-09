/**
 * SessionLimitsMonitor — 单 session CPU 配额/pids 上限监控与熔断
 *
 * 采样每个 session 的 cgroup 计数并判定：
 * - CPU：占用 ≥ cpu.max 配额 × 饱和比 且限流比 ≥ 阈值；再按输出停滞/高频分三档决定 strike 阈值
 * - pids：pids.current / pids.max ≥ 阈值
 * 逐维度维护独立的 interrupt/grace 状态，产出 interrupt/kill proposal（collector 模式）或直接执行（直连模式）。
 *
 * 会话状态 sessionStates 由壳 ResourceMonitor 持有（GC、只读快照、kill 后清理都在壳里），
 * 本类按传入的 map 读写；事件、proposal 收集与 kill 处置由壳通过 MonitorHost 提供。
 */

import type { SessionRegistry } from '../session/registry'
import { buildCircuitBreakerNotice } from './circuit-breaker-notice'
import type { ActionProposal } from './coordinator'
import type { RuntimeResourceScope } from './interface'
import { computeCpuPercent, computeThrottleRatio } from './resource-metrics'
import type {
  CircuitBreakerDimension,
  DimensionGraceState,
  MonitorHost,
  ResourceMonitorCallbacks,
  ResourceMonitorConfig,
  SamplePoint,
  SessionMonitorState,
} from './resource-monitor-types'

/** 创建默认的 per-dimension 状态 */
function createDimensionStates(): Record<CircuitBreakerDimension, DimensionGraceState> {
  return {
    cpu: { interruptedAt: null, wasInterrupted: false },
    memory: { interruptedAt: null, wasInterrupted: false },
    io: { interruptedAt: null, wasInterrupted: false },
    pids: { interruptedAt: null, wasInterrupted: false },
  }
}

export interface SessionLimitsMonitorDeps {
  registry: SessionRegistry
  config: Required<ResourceMonitorConfig>
  callbacks: ResourceMonitorCallbacks
  host: MonitorHost
}

export class SessionLimitsMonitor {
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly host: MonitorHost

  constructor(deps: SessionLimitsMonitorDeps) {
    this.registry = deps.registry
    this.config = deps.config
    this.callbacks = deps.callbacks
    this.host = deps.host
  }

  /** 一轮 per-session 采样与判定（CPU 配额 / pids 上限） */
  async check(
    states: Map<number, SessionMonitorState>,
    scopes: RuntimeResourceScope[],
    now: number,
  ): Promise<void> {
    const candidates: Array<{
      scope: RuntimeResourceScope
      state: SessionMonitorState
      cpuPercent: number
      throttleRatio: number
      pidsRatio: number
      appendRate: number
    }> = []

    for (const scope of scopes) {
      try {
        const result = await this.sampleSession(states, scope, now)
        if (result) candidates.push(result)
      } catch (err) {
        this.callbacks.onLog?.(`[ResourceMonitor] error sampling ${scope.sessionId}: ${err}`)
      }
    }

    // pids 检查
    for (const c of candidates) {
      const dimState = c.state.dimensionState.pids
      if (c.pidsRatio >= this.config.pidsThresholdRatio) {
        if (!c.state.saturatedSince.pids) c.state.saturatedSince.pids = now
        const sustainedMs = now - c.state.saturatedSince.pids
        if (sustainedMs >= this.config.cpuSustainedWindowMs) {
          // Deliver as proposal via evaluate(); direct execution kept for backward compat
          await this.executeSessionCircuitBreaker(
            c.scope,
            c.state,
            'pids',
            { pidsCurrent: (await c.scope.stats()).pidsCurrent, pidsMax: this.config.pidsMax },
            sustainedMs,
            now,
            dimState.wasInterrupted,
          )
        }
      } else {
        c.state.saturatedSince.pids = null
        dimState.wasInterrupted = false
      }
    }

    // CPU 检查 — per-session quota based on actual cpu.max
    const cpuCandidates = candidates.filter((c) => {
      // Skip if cpu.max=isMax (no quota) for this session
      if (c.state.cpuMaxQuotaCores <= 0) return false
      const quotaPercent = c.state.cpuMaxQuotaCores * 100
      return (
        c.cpuPercent >= quotaPercent * this.config.cpuSaturationRatio &&
        c.throttleRatio >= this.config.cpuThrottleRatioThreshold
      )
    })

    for (const c of cpuCandidates) {
      if (!c.state.saturatedSince.cpu) c.state.saturatedSince.cpu = now
    }
    for (const c of candidates) {
      if (!cpuCandidates.includes(c)) {
        c.state.saturatedSince.cpu = null
        c.state.dimensionState.cpu.wasInterrupted = false
        // Reset strikes when session recovers from CPU saturation
        if (c.state.cpuStrikes > 0) c.state.cpuStrikes = 0
      }
    }

    // Output classification: three categories → different strike thresholds
    const sustainedCandidates = cpuCandidates.filter((c) => {
      const sustainedMs = now - (c.state.saturatedSince.cpu ?? now)
      if (sustainedMs < this.config.cpuSustainedWindowMs) return false

      const entry = this.registry.get(c.scope.sessionId)
      if (!entry) return true // no entry → treat as NO_OUTPUT

      const outputAge = now - entry.lastRuntimeOutputAt
      const outputStalled =
        entry.lastRuntimeOutputAt <= 0 || outputAge >= this.config.cpuOutputStallMs

      // HIGH_FREQ output: use pre-computed appendRate from sampleSession
      if (!outputStalled && c.appendRate >= this.config.cpuHighFreqAppendRate) {
        return true
      }

      // NORMAL output: skip as safe
      if (!outputStalled) return false

      // NO_OUTPUT: allow through (stalled output)
      return true
    })

    if (sustainedCandidates.length > 0) {
      sustainedCandidates.sort((a, b) => b.cpuPercent - a.cpuPercent)
      const top = sustainedCandidates[0]
      const sustainedMs = now - (top.state.saturatedSince.cpu ?? now)

      // Increment strike (deferred to onAccepted in collectionMode, eager in non-collectionMode)
      const nextStrikes = top.state.cpuStrikes + 1
      if (!this.host.isCollecting()) {
        top.state.cpuStrikes = nextStrikes
      }

      // Determine action: interrupt first, kill only after multiple strikes
      // 3 strikes for NO_OUTPUT, 2 strikes for HIGH_FREQ
      const outputAge = (() => {
        const entry = this.registry.get(top.scope.sessionId)
        if (!entry) return 999_999
        return now - entry.lastRuntimeOutputAt
      })()
      const isHighFreq = outputAge < this.config.cpuOutputStallMs && outputAge >= 0
      const maxStrikes = isHighFreq ? 2 : 3
      const isKillAction = nextStrikes >= maxStrikes

      await this.executeSessionCircuitBreaker(
        top.scope,
        top.state,
        'cpu',
        {
          cpuPercent: top.cpuPercent,
          throttleRatio: top.throttleRatio,
          strikes: nextStrikes,
          outputCategory: isHighFreq ? 'high-freq' : 'no-output',
        },
        sustainedMs,
        now,
        isKillAction,
      )
    }
  }

  private async sampleSession(
    states: Map<number, SessionMonitorState>,
    scope: RuntimeResourceScope,
    now: number,
  ): Promise<{
    scope: RuntimeResourceScope
    state: SessionMonitorState
    cpuPercent: number
    throttleRatio: number
    pidsRatio: number
    appendRate: number
  } | null> {
    const sessionId = scope.sessionId
    let state = states.get(sessionId)
    if (!state || state.scopeRef !== scope) {
      state = {
        sessionId,
        scopeRef: scope,
        lastSample: null,
        saturatedSince: { cpu: null, memory: null, io: null, pids: null },
        dimensionState: createDimensionStates(),
        cpuMaxQuotaCores: -1,
        cpuStrikes: 0,
        lastRuntimeOutputCount: 0,
      }
      states.set(sessionId, state)
    }

    // Read actual cpu.max once per session
    if (state.cpuMaxQuotaCores < 0) {
      try {
        const cpuMax = await scope.readCpuMax()
        if (cpuMax.isMax || cpuMax.quota <= 0) {
          state.cpuMaxQuotaCores = 0 // 0 = disabled
        } else {
          state.cpuMaxQuotaCores = cpuMax.quota / cpuMax.period
        }
      } catch {
        // fallback to global config when cgroup read fails (e.g., noop scope)
        state.cpuMaxQuotaCores = this.config.cpuMaxQuotaCores
      }
    }

    // 检查各维度的 grace 状态（per-dimension 独立）
    for (const dim of ['cpu', 'pids'] as CircuitBreakerDimension[]) {
      const dimState = state.dimensionState[dim]
      if (dimState.interruptedAt) {
        const elapsed = now - dimState.interruptedAt
        if (elapsed < this.config.graceMs) {
          // 该维度在 grace 中，不采样不返回候选
          return null
        }
        // grace 结束，清除 interruptedAt，更新 lastSample 基线
        dimState.interruptedAt = null
        const stats = await scope.stats()
        state.lastSample = { timestamp: now, stats }
        return null
      }
    }

    const stats = await scope.stats()
    const currentSample: SamplePoint = { timestamp: now, stats }

    if (!state.lastSample) {
      state.lastSample = currentSample
      return null
    }

    const cpuPercent = computeCpuPercent(state.lastSample, currentSample)
    const throttleRatio = computeThrottleRatio(state.lastSample, currentSample)
    const pidsRatio = stats.pidsCurrent / this.config.pidsMax

    // Compute outputRate BEFORE updating lastSample (uses old timestamp)
    let appendRate = 0
    const entry = this.registry.get(sessionId)
    if (entry) {
      const dtSec = (now - state.lastSample.timestamp) / 1000
      if (dtSec > 0) {
        appendRate = (entry.runtimeOutputCount - state.lastRuntimeOutputCount) / dtSec
      }
      state.lastRuntimeOutputCount = entry.runtimeOutputCount
    }

    const result = { scope, state, cpuPercent, throttleRatio, pidsRatio, appendRate }
    state.lastSample = currentSample
    return result
  }

  /** per-session 熔断执行 */
  private async executeSessionCircuitBreaker(
    scope: RuntimeResourceScope,
    state: SessionMonitorState,
    dimension: CircuitBreakerDimension,
    metrics: Record<string, number | string>,
    sustainedMs: number,
    now: number,
    alreadyInterrupted: boolean,
  ): Promise<void> {
    const sessionId = scope.sessionId
    const dimState = state.dimensionState[dimension]

    if (!alreadyInterrupted) {
      this.host.emit({
        sessionId,
        dimension,
        action: 'interrupt',
        metrics,
        sustainedMs,
      })
      this.callbacks.onLog?.(
        `[ResourceMonitor] ${dimension} interrupt: session=${sessionId} metrics=${JSON.stringify(metrics)} sustained=${sustainedMs}ms`,
      )

      // Collection mode: push proposal instead of executing
      const notice = buildCircuitBreakerNotice({
        dimension,
        metrics,
        sustainedMs,
        action: 'interrupt',
      })
      if (this.host.isCollecting()) {
        this.host.propose({
          sessionId,
          source: 'resource-monitor',
          dimension: dimension as ActionProposal['dimension'],
          action: 'interrupt',
          priority: 0,
          metrics: { ...metrics, sustainedMs },
          sustainedMs,
          onAccepted: () => {
            dimState.interruptedAt = now
            dimState.wasInterrupted = true
            // Defer CPU strike increment to proposal acceptance
            if (dimension === 'cpu') {
              state.cpuStrikes++
            }
            this.callbacks.onInterrupt?.({ sessionId, dimension, notice })
          },
        })
        return
      }

      try {
        await this.registry.interrupt(sessionId)
      } catch {
        /* best-effort */
      }

      dimState.interruptedAt = now
      dimState.wasInterrupted = true
      this.callbacks.onInterrupt?.({ sessionId, dimension, notice })
      return
    }

    // kill
    this.host.emit({
      sessionId,
      dimension,
      action: 'kill',
      metrics,
      sustainedMs,
    })
    this.callbacks.onLog?.(
      `[ResourceMonitor] ${dimension} kill: session=${sessionId} metrics=${JSON.stringify(metrics)} sustained=${sustainedMs}ms`,
    )

    // Collection mode: push proposal instead of executing
    if (this.host.isCollecting()) {
      this.host.propose({
        sessionId,
        source: 'resource-monitor',
        dimension: dimension as ActionProposal['dimension'],
        action: 'kill',
        priority: 0,
        metrics: { ...metrics, sustainedMs },
        sustainedMs,
        onAccepted: async () => {
          try {
            await this.host.kill(sessionId, dimension, metrics, sustainedMs)
          } catch {
            /* best-effort */
          }
        },
      })
      return
    }

    await this.host.kill(sessionId, dimension, metrics, sustainedMs)
  }
}

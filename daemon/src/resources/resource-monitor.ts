/**
 * ResourceMonitor — session 资源监控 + 自动熔断（编排壳）
 *
 * 定时采样所有活跃 session 的 cgroup 指标，多维度检测异常，
 * 自动 interrupt → 300ms grace → runtime close → cgroup drain/hard-kill fallback → 写审计 comment。
 *
 * 本文件只负责编排与公共入口：
 * - 采样循环与重入保护（sampleAndCheck / evaluate），collector 模式下的 proposal 收集
 * - 只读快照（getBreakerSnapshots / freezeSnapshot）与 kill 处置（doKill）
 * - 装配两个互不共享状态的检测域：SessionsPressureMonitor（sessions 子树内存/IO 聚合压力）、
 *   SessionLimitsMonitor（单 session CPU 配额/pids 上限）
 *
 * 监控维度：
 * - CPU：持续打满配额 + throttling 增长 + RuntimeOutput 无新输出 → interrupt → kill（选 top consumer）
 * - 内存：sessions 子树 memory.pressure full avg10 ≥ 阈值持续 N 秒 → 选 anon 最大 victim → kill
 * - IO：sessions 子树 io.pressure some 或 full 任一达阈值持续 N 秒 → 选会话 io.pressure some 最大 victim → kill
 *   （内核侧写回/btrfs 提交卡住时 full 上不去，所以 some 是主信号；阈值与窗口见 limits.ts）
 * - pids：pids.current / pids.max ≥ 90% → interrupt → kill
 *
 * 每个维度独立维护 interrupt/grace 状态，避免跨维度干扰。
 * 成功提交的 RuntimeOutput 作为 turn 输出信号（有 raw 活动 = 正常工作，不杀）。
 */

import { EventEmitter } from 'node:events'
import type { SessionRegistry } from '../session/registry'
import { buildCircuitBreakerNotice } from './circuit-breaker-notice'
import type { ActionProposal } from './coordinator'
import {
  CGROUP_PIDS_MAX,
  CIRCUIT_BREAKER_GRACE_MS,
  CPU_HIGH_FREQ_APPEND_RATE,
  CPU_OUTPUT_STALL_MS,
  CPU_SUSTAINED_WINDOW_MS,
  CPU_THROTTLE_RATIO_THRESHOLD,
  IO_FULL_PRESSURE_THRESHOLD,
  IO_PRESSURE_SUSTAINED_MS,
  IO_SOME_PRESSURE_THRESHOLD,
} from './limits'
import type { ResourceGuard } from './resource-guard'
import { computeCpuPercent, computeThrottleRatio } from './resource-metrics'
import type {
  AuditInfo,
  BreakerSnapshot,
  CircuitBreakerDimension,
  CircuitBreakerEvent,
  MonitorHost,
  PsiHealth,
  ResourceMonitorCallbacks,
  ResourceMonitorConfig,
  ResourceSnapshot,
  SamplePoint,
  SessionMonitorState,
  SessionResourceSnapshot,
} from './resource-monitor-types'
import { SessionLimitsMonitor } from './session-limits-monitor'
import { SessionsPressureMonitor } from './sessions-pressure-monitor'

// ─── ResourceMonitor ───────────────────────────────────────────────

export class ResourceMonitor {
  private readonly resourceGuard: ResourceGuard
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly sessionStates = new Map<number, SessionMonitorState>()
  private running = false
  private readonly emitter = new EventEmitter()
  /** 是否在 proposal 收集模式（evaluate() 调用中）；true 时不直接执行 interrupt/kill */
  private collectionMode = false
  /** proposal 收集模式下的暂存队列 */
  private pendingProposals: ActionProposal[] = []
  /** 两个检测域共用的协作面：事件、proposal 收集、kill 处置 */
  private readonly host: MonitorHost
  private readonly pressureMonitor: SessionsPressureMonitor
  private readonly limitsMonitor: SessionLimitsMonitor

  constructor(
    resourceGuard: ResourceGuard,
    registry: SessionRegistry,
    config: ResourceMonitorConfig = {},
    callbacks: ResourceMonitorCallbacks = {},
  ) {
    this.resourceGuard = resourceGuard
    this.registry = registry
    this.config = {
      graceMs: config.graceMs ?? CIRCUIT_BREAKER_GRACE_MS,
      cpuSustainedWindowMs: config.cpuSustainedWindowMs ?? CPU_SUSTAINED_WINDOW_MS,
      cpuMaxQuotaCores: config.cpuMaxQuotaCores ?? 0,
      cpuSaturationRatio: config.cpuSaturationRatio ?? 0.9,
      cpuThrottleRatioThreshold: config.cpuThrottleRatioThreshold ?? CPU_THROTTLE_RATIO_THRESHOLD,
      cpuOutputStallMs: config.cpuOutputStallMs ?? CPU_OUTPUT_STALL_MS,
      cpuHighFreqAppendRate: config.cpuHighFreqAppendRate ?? CPU_HIGH_FREQ_APPEND_RATE,
      memoryPressureThreshold: config.memoryPressureThreshold ?? 60,
      memorySustainedWindowMs: config.memorySustainedWindowMs ?? 30_000,
      ioSomePressureThreshold: config.ioSomePressureThreshold ?? IO_SOME_PRESSURE_THRESHOLD,
      ioFullPressureThreshold: config.ioFullPressureThreshold ?? IO_FULL_PRESSURE_THRESHOLD,
      ioSustainedWindowMs: config.ioSustainedWindowMs ?? IO_PRESSURE_SUSTAINED_MS,
      pidsMax: config.pidsMax ?? CGROUP_PIDS_MAX,
      pidsThresholdRatio: config.pidsThresholdRatio ?? 0.9,
      slowRoundLogMs: config.slowRoundLogMs ?? 3000,
      getSessionsPressure: config.getSessionsPressure,
    } as Required<ResourceMonitorConfig>
    this.callbacks = callbacks
    this.host = {
      emit: (event) => {
        this.emitter.emit('circuit-breaker', event)
      },
      isCollecting: () => this.collectionMode,
      propose: (proposal) => {
        this.pendingProposals.push(proposal)
      },
      kill: (sessionId, dimension, metrics, sustainedMs) =>
        this.doKill(sessionId, dimension, metrics, sustainedMs),
    }
    this.pressureMonitor = new SessionsPressureMonitor({
      resourceGuard,
      registry,
      config: this.config,
      callbacks: this.callbacks,
      host: this.host,
    })
    this.limitsMonitor = new SessionLimitsMonitor({
      registry,
      config: this.config,
      callbacks: this.callbacks,
      host: this.host,
    })
  }

  on(event: 'circuit-breaker', listener: (event: CircuitBreakerEvent) => void): void {
    this.emitter.on(event, listener)
  }

  getSessionState(sessionId: number): SessionMonitorState | undefined {
    return this.sessionStates.get(sessionId)
  }

  // ─── 核心循环 ──────────────────────────────────────────────────

  /**
   * 执行一轮采样与检测。
   *
   * 生产由 Coordinator 经 evaluate()（collection 模式，产出 proposal）驱动；
   * 单元测试可直接调用本方法（非 collection 模式，直接执行 interrupt/kill）逐轮推进。
   * `running` 重入保护确保上一轮未结束时本轮跳过，不堆积。
   */
  async sampleAndCheck(): Promise<void> {
    if (this.running) {
      this.callbacks.onLog?.(
        '[ResourceMonitor] sampleAndCheck skipped: previous round still running',
      )
      return
    }
    this.running = true
    try {
      const scopes = this.resourceGuard.listActiveScopes()
      const now = Date.now()

      // GC: remove states for sessions no longer in active scopes
      const activeIds = new Set(scopes.map((s) => s.sessionId))
      for (const sessionId of this.sessionStates.keys()) {
        if (!activeIds.has(sessionId)) {
          this.sessionStates.delete(sessionId)
        }
      }

      await this.pressureMonitor.check(now, scopes)
      await this.limitsMonitor.check(this.sessionStates, scopes, now)

      // 慢轮告警：单轮耗时超阈值 → 采样成本过高或某个 await 卡住，用于观测/校准
      const elapsed = Date.now() - now
      if (elapsed >= this.config.slowRoundLogMs) {
        this.callbacks.onLog?.(
          `[ResourceMonitor] slow sampling round: ${elapsed}ms (scopes=${scopes.length})`,
        )
      }
    } finally {
      this.running = false
    }
  }

  /**
   * Coordinator 接口：执行一轮采样并将检测结果输出为 ActionProposal[]。
   * 设置 collectionMode 后内部方法不直接执行 interrupt/kill，改为收集 proposal。
   */
  async evaluate(): Promise<ActionProposal[]> {
    this.collectionMode = true
    this.pendingProposals = []

    try {
      await this.sampleAndCheck()
      return [...this.pendingProposals]
    } finally {
      this.collectionMode = false
      this.pendingProposals = []
    }
  }

  // ─── 只读快照 ──────────────────────────────────────────────────

  /** 暴露 PSI 健康状态（供 /api/daemon/status 使用） */
  getPsiHealth(): PsiHealth {
    return this.pressureMonitor.getPsiHealth()
  }

  /** Breaker 快照（只读，供前端熔断徽章） */
  getBreakerSnapshots(): Map<number, BreakerSnapshot> {
    const result = new Map<number, BreakerSnapshot>()
    for (const [sessionId, state] of this.sessionStates) {
      let breaker: BreakerSnapshot = { state: 'normal' }
      for (const dim of ['cpu', 'memory', 'io', 'pids'] as CircuitBreakerDimension[]) {
        const dimState = state.dimensionState[dim]
        if (dimState.interruptedAt) {
          breaker = {
            state: 'interrupted',
            dimension: dim,
            since: dimState.interruptedAt,
          }
          break
        }
      }
      result.set(sessionId, breaker)
    }

    return result
  }

  /** 资源快照（只读，供 daemon/resource API，不碰监控主循环） */
  async freezeSnapshot(): Promise<ResourceSnapshot> {
    const scopes = this.resourceGuard.listActiveScopes()
    const breakers = this.getBreakerSnapshots()
    const sessions: SessionResourceSnapshot[] = []

    for (const scope of scopes) {
      const sessionId = scope.sessionId
      const state = this.sessionStates.get(sessionId)

      try {
        const stats = await scope.stats()
        const now = Date.now()

        // CPU rate from last sample
        let cpuCores = 0
        let cpuThrottleRatio = 0
        if (state?.lastSample) {
          const currSample: SamplePoint = { timestamp: now, stats }
          // computeCpuPercent returns single-core percentage (e.g. 560 = 5.6 cores)
          cpuCores = computeCpuPercent(state.lastSample, currSample) / 100
          cpuThrottleRatio = computeThrottleRatio(state.lastSample, currSample)
        }

        // IO rate (read/write separated)
        let ioReadBps = 0
        let ioWriteBps = 0
        if (state?.lastSample) {
          const prevIoRead = state.lastSample.stats.ioStats.reduce((sum, e) => sum + e.rbytes, 0)
          const prevIoWrite = state.lastSample.stats.ioStats.reduce((sum, e) => sum + e.wbytes, 0)
          const currIoRead = stats.ioStats.reduce((sum, e) => sum + e.rbytes, 0)
          const currIoWrite = stats.ioStats.reduce((sum, e) => sum + e.wbytes, 0)
          const deltaSec = (now - state.lastSample.timestamp) / 1000
          if (deltaSec > 0) {
            ioReadBps = Math.max(0, (currIoRead - prevIoRead) / deltaSec)
            ioWriteBps = Math.max(0, (currIoWrite - prevIoWrite) / deltaSec)
          }
        }

        // CPU quota cores
        let cpuQuotaCores = 0
        if (state?.cpuMaxQuotaCores && state.cpuMaxQuotaCores > 0) {
          cpuQuotaCores = state.cpuMaxQuotaCores
        } else {
          try {
            const cpuMax = await scope.readCpuMax()
            if (!cpuMax.isMax && cpuMax.quota > 0) {
              cpuQuotaCores = cpuMax.quota / cpuMax.period
            }
          } catch {
            // leave as 0
          }
        }

        sessions.push({
          sessionId,
          cpuCores,
          cpuQuotaCores,
          cpuThrottleRatio,
          memoryCurrentBytes: stats.memoryCurrent,
          memoryAnonBytes: stats.memoryAnon,
          memoryPeakBytes: stats.memoryPeak,
          memoryOomKills: stats.memoryEvents.oomKill,
          ioReadBps,
          ioWriteBps,
          pidsCurrent: stats.pidsCurrent,
          pidsMax: this.config.pidsMax,
          breaker: breakers.get(sessionId) ?? { state: 'normal' },
        })
      } catch {
        /* scope may have closed between listActiveScopes and stats() */
      }
    }

    return { sessions }
  }

  // ─── kill 处置 ────────────────────────────────────────────────

  /** 执行 kill 动作（audit + registry.close；scope 内部负责 drain 后的 hard kill） */
  private async doKill(
    sessionId: number,
    dimension: CircuitBreakerDimension,
    metrics: Record<string, number | string>,
    sustainedMs: number,
  ): Promise<void> {
    const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
    const entry = this.registry.get(sessionId)
    const notice = buildCircuitBreakerNotice({ dimension, metrics, sustainedMs, action: 'kill' })
    let cleanupOutcome: AuditInfo['cleanupOutcome']
    try {
      cleanupOutcome = await this.registry.close(sessionId, {
        closeCause: 'resource_killed',
        dimension,
        metrics,
        sustainedMs,
        notice,
      })
    } catch {
      cleanupOutcome = undefined
    }
    if (entry) {
      try {
        this.callbacks.onKilled?.({
          sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
        })
      } catch {
        /* best-effort */
      }
    }
    if (entry && this.callbacks.onAudit) {
      await this.callbacks
        .onAudit({
          sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
          runtimeType,
          dimension,
          metrics,
          sustainedMs,
          action: 'kill',
          killSuccess: cleanupOutcome === 'hard-kill-succeeded',
          cleanupOutcome,
        })
        .catch(() => {
          /* best-effort */
        })
    }

    this.sessionStates.delete(sessionId)
  }
}

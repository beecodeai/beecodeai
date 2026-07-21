/**
 * ResourceMonitor — session 资源监控 + 自动熔断
 *
 * 定时采样所有活跃 session 的 cgroup 指标，多维度检测异常，
 * 自动 interrupt → grace → kill → close → 写审计 comment。
 *
 * 监控维度：
 * - CPU：持续打满配额 + throttling 增长 + RuntimeOutput 无新输出 → interrupt → kill（选 top consumer）
 * - 内存：daemon 子树 memory.pressure full avg10 ≥ 阈值持续 N 秒 → 选 anon 最大 victim → kill
 * - IO：daemon 子树 io.pressure full avg10 ≥ 阈值持续 N 秒 → 选 IO delta 最大 victim → kill
 * - pids：pids.current / pids.max ≥ 90% → interrupt → kill
 *
 * 每个维度独立维护 interrupt/grace 状态，避免跨维度干扰。
 * 成功提交的 RuntimeOutput 作为 turn 输出信号（有 raw 活动 = 正常工作，不杀）。
 */

import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import {
  getCgroupPidsMax,
  getCircuitBreakerGraceMs,
  getCpuHighFreqAppendRate,
  getCpuOutputStallMs,
  getCpuSustainedWindowMs,
  getCpuThrottleRatioThreshold,
} from '../env-config'
import type { SessionRegistry } from '../session/registry'
import type { ActionProposal } from './coordinator'
import type { ResourceStats, RuntimeResourceScope } from './interface'
import type { ResourceGuard } from './resource-guard'

// ─── 类型定义 ──────────────────────────────────────────────────────

export type CircuitBreakerDimension = 'cpu' | 'memory' | 'io' | 'pids'

/** PSI 读取成功结果 */
export interface PsiReadOk {
  ok: true
  value: number
}

/** PSI 读取失败结果 */
export interface PsiReadError {
  ok: false
  error: { code: string; message: string }
}

export type PsiReadResult = PsiReadOk | PsiReadError

/** PSI 健康状态（暴露给 /api/status 和 CLI status） */
export interface PsiHealth {
  memory: 'unknown' | 'ok' | 'error'
  io: 'unknown' | 'ok' | 'error'
  path: string
}

/** PSI 维度标签 */
export type PsiDimension = 'memory' | 'io'

export interface SamplePoint {
  timestamp: number
  stats: ResourceStats
}

/** 单维度的 interrupt/grace 状态 */
interface DimensionGraceState {
  interruptedAt: number | null
  wasInterrupted: boolean
}

/** session 监控状态（per-dimension 隔离） */
interface SessionMonitorState {
  sessionId: string
  /** 创建该 state 时对应的 scope（用于检测 scope 替换，如 reopen 场景） */
  scopeRef: RuntimeResourceScope
  lastSample: SamplePoint | null
  /** 各维度持续异常的起始时间 */
  saturatedSince: Record<CircuitBreakerDimension, number | null>
  /** 各维度独立的 interrupt/grace 状态 */
  dimensionState: Record<CircuitBreakerDimension, DimensionGraceState>
  /** 该 session 的实际 cpu.max 配额核数（-1 = 未读取，0 = isMax 禁用 CPU 熔断） */
  cpuMaxQuotaCores: number
  /** CPU 维度 strike 计数 */
  cpuStrikes: number
  /** 上次采样的 RuntimeOutput 数（用于计算 outputRate delta） */
  lastRuntimeOutputCount: number
}

/** daemon 级 grace 状态（独立于 per-session） */
interface DaemonGraceState {
  interruptedAt: number | null
  interruptedDimension: 'memory' | 'io' | null
  victimSessionId: string | null
  victimTaskId: string | null
  victimAgentId: string | null
  runtimeType: string | null
  interruptMetrics: Record<string, number | string> | null
  interruptSustainedMs: number | null
  /** interrupt 时的 IO delta（用于审计） */
  ioDeltaAtInterrupt?: number
}

export interface CircuitBreakerEvent {
  sessionId: string
  dimension: CircuitBreakerDimension
  action: 'interrupt' | 'kill'
  metrics: Record<string, number | string>
  sustainedMs: number
  killSuccess?: boolean
}

/** Per-session breaker snapshot (只读，供 API/前端使用) */
export interface BreakerSnapshot {
  state: 'normal' | 'interrupted'
  dimension?: CircuitBreakerDimension
  since?: number
}

/** Per-session 资源快照 (只读，供 daemon/resource API 使用) */
export interface SessionResourceSnapshot {
  sessionId: string
  cpuCores: number
  cpuQuotaCores: number
  cpuThrottleRatio: number
  memoryCurrentBytes: number
  memoryAnonBytes: number
  memoryPeakBytes: number
  memoryOomKills: number
  ioReadBps: number
  ioWriteBps: number
  pidsCurrent: number
  pidsMax: number
  breaker: BreakerSnapshot
}

/** 全局资源快照 (只读，供 daemon/resource API 使用) */
export interface ResourceSnapshot {
  activeSessionCount: number
  sessions: SessionResourceSnapshot[]
}

export interface AuditInfo {
  sessionId: string
  taskId: string
  agentId: string
  runtimeType: string
  dimension: CircuitBreakerDimension
  metrics: Record<string, number | string>
  sustainedMs: number
  action: 'kill' | 'victim-vanished'
  killSuccess?: boolean
}

export interface ResourceMonitorConfig {
  graceMs?: number
  cpuSustainedWindowMs?: number
  /** session cpu.max 配额对应的核数（优先读实际 cgroup cpu.max，此值为 fallback） */
  cpuMaxQuotaCores?: number
  cpuSaturationRatio?: number
  /** CPU throttling ratio 阈值 delta(nr_throttled)/delta(nr_periods)，默认 0.5 */
  cpuThrottleRatioThreshold?: number
  /** CPU 输出停滞判定阈值（ms）；RuntimeOutput 超过此值认为 turn 无新输出，默认 120000 */
  cpuOutputStallMs?: number
  /** CPU 高频输出判定阈值 (events/s)，默认 50 */
  cpuHighFreqAppendRate?: number
  memoryPressureThreshold?: number
  memorySustainedWindowMs?: number
  ioPressureThreshold?: number
  ioSustainedWindowMs?: number
  pidsMax?: number
  pidsThresholdRatio?: number
  /** 单轮采样耗时超过此阈值（ms）时打慢轮告警（观测采样成本/卡死）；默认 3000 */
  slowRoundLogMs?: number
  /**
   * daemon 级压力采样回调（依赖注入，用于测试可控性）。
   *
   * 不提供时默认从 cgroup 文件读 real PSI；测试可通过注入返回合成值。
   */
  getDaemonPressure?: () => Promise<{ memory: number; io: number }>
}

export interface ResourceMonitorCallbacks {
  onAudit?: (info: AuditInfo) => Promise<void>
  onLog?: (message: string) => void
  getRuntimeType?: (sessionId: string) => string
}

// ─── 纯函数 ────────────────────────────────────────────────────────

export function computeCpuPercent(prev: SamplePoint, curr: SamplePoint): number {
  const deltaWallUs = (curr.timestamp - prev.timestamp) * 1000
  if (deltaWallUs <= 0) return 0
  const deltaCpuUs = curr.stats.cpuUsageUsec - prev.stats.cpuUsageUsec
  return (deltaCpuUs / deltaWallUs) * 100
}

export function isThrottlingGrowing(prev: SamplePoint, curr: SamplePoint): boolean {
  return curr.stats.cpuNrThrottled > prev.stats.cpuNrThrottled
}

/** 计算限流比例 delta(nr_throttled) / delta(nr_periods) */
export function computeThrottleRatio(prev: SamplePoint, curr: SamplePoint): number {
  const deltaPeriods = curr.stats.cpuNrPeriods - prev.stats.cpuNrPeriods
  if (deltaPeriods <= 0) return 0
  const deltaThrottled = curr.stats.cpuNrThrottled - prev.stats.cpuNrThrottled
  return deltaThrottled / deltaPeriods
}

export function computeIoRate(prev: SamplePoint, curr: SamplePoint): number {
  const deltaSec = (curr.timestamp - prev.timestamp) / 1000
  if (deltaSec <= 0) return 0
  const prevIo = prev.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  const currIo = curr.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  return (currIo - prevIo) / deltaSec
}

/** 计算 IO delta（当前累计 - 上次采样累计） */
export function computeIoDelta(prev: SamplePoint, curr: SamplePoint): number {
  const prevIo = prev.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  const currIo = curr.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  return Math.max(0, currIo - prevIo)
}

// ─── daemon 级系统采样 ──────────────────────────────────────────────

async function readDaemonMemoryPressure(daemonCgroupPath: string): Promise<PsiReadResult> {
  if (!daemonCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'daemonCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${daemonCgroupPath}/memory.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    if (!match) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'missing full avg10 in memory.pressure' },
      }
    }
    const value = parseFloat(match[1])
    if (Number.isNaN(value)) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'full avg10 is NaN in memory.pressure' },
      }
    }
    return { ok: true, value }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    const message = (err as Error).message ?? String(err)
    return { ok: false, error: { code, message } }
  }
}

async function readDaemonIoPressure(daemonCgroupPath: string): Promise<PsiReadResult> {
  if (!daemonCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'daemonCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${daemonCgroupPath}/io.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    if (!match) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'missing full avg10 in io.pressure' },
      }
    }
    const value = parseFloat(match[1])
    if (Number.isNaN(value)) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'full avg10 is NaN in io.pressure' },
      }
    }
    return { ok: true, value }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN'
    const message = (err as Error).message ?? String(err)
    return { ok: false, error: { code, message } }
  }
}

// ─── 辅助函数 ──────────────────────────────────────────────────────

/** 创建默认的 per-dimension 状态 */
function createDimensionStates(): Record<CircuitBreakerDimension, DimensionGraceState> {
  return {
    cpu: { interruptedAt: null, wasInterrupted: false },
    memory: { interruptedAt: null, wasInterrupted: false },
    io: { interruptedAt: null, wasInterrupted: false },
    pids: { interruptedAt: null, wasInterrupted: false },
  }
}

// ─── ResourceMonitor ───────────────────────────────────────────────

export class ResourceMonitor {
  private readonly resourceGuard: ResourceGuard
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly sessionStates = new Map<string, SessionMonitorState>()
  private running = false
  private readonly emitter = new EventEmitter()
  private readonly daemonCgroupPath: string
  private memoryPressureSince: number | null = null
  private ioPressureSince: number | null = null
  private daemonGrace: DaemonGraceState = {
    interruptedAt: null,
    interruptedDimension: null,
    victimSessionId: null,
    victimTaskId: null,
    victimAgentId: null,
    runtimeType: null,
    interruptMetrics: null,
    interruptSustainedMs: null,
  }
  /** PSI 错误追踪：key = "path:filename:errorCode" → 首次发生时间 */
  private readonly psiErrorKeys = new Map<string, number>()
  /** PSI 健康维度状态 */
  private psiHealth: { memory: 'unknown' | 'ok' | 'error'; io: 'unknown' | 'ok' | 'error' } = {
    memory: 'unknown',
    io: 'unknown',
  }
  /** 最近一次成功采样的 daemon pressure 值（供 executeDaemonCircuitBreaker 复用，避免失败转 0） */
  private lastDaemonPressure: { memory: number; io: number } | null = null
  /** 是否在 proposal 收集模式（evaluate() 调用中）；true 时不直接执行 interrupt/kill */
  private collectionMode = false
  /** proposal 收集模式下的暂存队列 */
  private pendingProposals: ActionProposal[] = []

  constructor(
    resourceGuard: ResourceGuard,
    registry: SessionRegistry,
    config: ResourceMonitorConfig = {},
    callbacks: ResourceMonitorCallbacks = {},
  ) {
    this.resourceGuard = resourceGuard
    this.registry = registry
    this.config = {
      graceMs: config.graceMs ?? getCircuitBreakerGraceMs(),
      cpuSustainedWindowMs: config.cpuSustainedWindowMs ?? getCpuSustainedWindowMs(),
      cpuMaxQuotaCores: config.cpuMaxQuotaCores ?? 0,
      cpuSaturationRatio: config.cpuSaturationRatio ?? 0.9,
      cpuThrottleRatioThreshold: config.cpuThrottleRatioThreshold ?? getCpuThrottleRatioThreshold(),
      cpuOutputStallMs: config.cpuOutputStallMs ?? getCpuOutputStallMs(),
      cpuHighFreqAppendRate: config.cpuHighFreqAppendRate ?? getCpuHighFreqAppendRate(),
      memoryPressureThreshold: config.memoryPressureThreshold ?? 60,
      memorySustainedWindowMs: config.memorySustainedWindowMs ?? 30_000,
      ioPressureThreshold: config.ioPressureThreshold ?? 60,
      ioSustainedWindowMs: config.ioSustainedWindowMs ?? 30_000,
      pidsMax: config.pidsMax ?? getCgroupPidsMax(),
      pidsThresholdRatio: config.pidsThresholdRatio ?? 0.9,
      slowRoundLogMs: config.slowRoundLogMs ?? 3000,
      getDaemonPressure: config.getDaemonPressure,
    } as Required<ResourceMonitorConfig>
    this.callbacks = callbacks
    this.daemonCgroupPath = resourceGuard.daemonCgroupPath
  }

  on(event: 'circuit-breaker', listener: (event: CircuitBreakerEvent) => void): void {
    this.emitter.on(event, listener)
  }

  getSessionState(sessionId: string): SessionMonitorState | undefined {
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

      await this.checkDaemonPressure(now)
      await this.checkDaemonGrace(scopes, now)
      await this.checkPerSession(scopes, now)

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

  // ─── daemon 级内存/IO 监控 ─────────────────────────────────────

  private async checkDaemonPressure(now: number): Promise<void> {
    const { memory, io } = await this.readDaemonPressure()

    // 内存压力
    if (memory.ok) {
      this.trackPsiSuccess('memory')
      this.lastDaemonPressure = this.lastDaemonPressure ?? { memory: 0, io: 0 }
      this.lastDaemonPressure.memory = memory.value
      if (memory.value >= this.config.memoryPressureThreshold) {
        if (!this.memoryPressureSince) this.memoryPressureSince = now
      } else {
        this.memoryPressureSince = null
      }
    } else {
      this.trackPsiError('memory', memory.error)
      this.memoryPressureSince = null
    }

    // IO 压力
    if (io.ok) {
      this.trackPsiSuccess('io')
      this.lastDaemonPressure = this.lastDaemonPressure ?? { memory: 0, io: 0 }
      this.lastDaemonPressure.io = io.value
      if (io.value >= this.config.ioPressureThreshold) {
        if (!this.ioPressureSince) this.ioPressureSince = now
      } else {
        this.ioPressureSince = null
      }
    } else {
      this.trackPsiError('io', io.error)
      this.ioPressureSince = null
    }
  }

  /** 记录 PSI 读取成功，如有恢复则打 info */
  private trackPsiSuccess(dimension: PsiDimension): void {
    if (this.psiHealth[dimension] === 'error') {
      const filename = dimension === 'memory' ? 'memory.pressure' : 'io.pressure'
      this.callbacks.onLog?.(
        `[ResourceMonitor] PSI ${dimension} reading recovered (${this.daemonCgroupPath}/${filename})`,
      )
    }
    this.psiHealth[dimension] = 'ok'
    // 清理该维度的所有错误 key
    const prefix = `${this.daemonCgroupPath}:${dimension === 'memory' ? 'memory.pressure' : 'io.pressure'}:`
    for (const key of this.psiErrorKeys.keys()) {
      if (key.startsWith(prefix)) this.psiErrorKeys.delete(key)
    }
  }

  /** 记录 PSI 读取失败，首次或错误变化时才告警 */
  private trackPsiError(dimension: PsiDimension, error: { code: string; message: string }): void {
    const filename = dimension === 'memory' ? 'memory.pressure' : 'io.pressure'
    const key = `${this.daemonCgroupPath}:${filename}:${error.code}`

    if (!this.psiErrorKeys.has(key)) {
      this.psiErrorKeys.set(key, Date.now())
      this.callbacks.onLog?.(
        `[ResourceMonitor] PSI ${dimension} reading failed: ` +
          `path=${this.daemonCgroupPath}/${filename} ` +
          `error=${error.code}: ${error.message}`,
      )
    }
    this.psiHealth[dimension] = 'error'
  }

  /** 暴露 PSI 健康状态（供 /api/status 使用） */
  getPsiHealth(): PsiHealth {
    return {
      memory: this.psiHealth.memory,
      io: this.psiHealth.io,
      path: this.daemonCgroupPath,
    }
  }

  /** Breaker 快照（只读，供前端熔断徽章） */
  getBreakerSnapshots(): Map<string, BreakerSnapshot> {
    const result = new Map<string, BreakerSnapshot>()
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

    // Also include daemon-level grace victim (memory/IO pressure)
    if (
      this.daemonGrace.interruptedAt &&
      this.daemonGrace.victimSessionId &&
      this.daemonGrace.interruptedDimension
    ) {
      const dim = this.daemonGrace.interruptedDimension
      result.set(this.daemonGrace.victimSessionId, {
        state: 'interrupted',
        dimension: dim,
        since: this.daemonGrace.interruptedAt,
      })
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

    return {
      activeSessionCount: scopes.length,
      sessions,
    }
  }

  /** 读 daemon 级资源压力（优先用注入回调，fallback 到 cgroup 文件） */
  private async readDaemonPressure(): Promise<{
    memory: PsiReadResult
    io: PsiReadResult
  }> {
    if (this.config.getDaemonPressure) {
      const result = await this.config.getDaemonPressure()
      return {
        memory: { ok: true, value: result.memory },
        io: { ok: true, value: result.io },
      }
    }
    return {
      memory: await readDaemonMemoryPressure(this.daemonCgroupPath),
      io: await readDaemonIoPressure(this.daemonCgroupPath),
    }
  }

  private async checkDaemonGrace(scopes: RuntimeResourceScope[], now: number): Promise<void> {
    if (this.daemonGrace.interruptedAt) {
      const elapsed = now - this.daemonGrace.interruptedAt
      if (elapsed < this.config.graceMs) return

      // grace 结束
      const dim = this.daemonGrace.interruptedDimension!
      const stillUnderPressure =
        dim === 'memory' ? this.memoryPressureSince !== null : this.ioPressureSince !== null

      if (stillUnderPressure) {
        // 仍异常 → kill（必须是同一个 victim）
        const victimId = this.daemonGrace.victimSessionId!
        const victim = scopes.find((s) => s.sessionId === victimId)
        if (victim) {
          await this.executeDaemonCircuitBreaker(
            victim,
            dim,
            now,
            true,
            this.daemonGrace.ioDeltaAtInterrupt,
          )
        } else {
          // victim 在 grace 期间消失 → 记录审计/日志，不杀新 victim
          this.callbacks.onLog?.(
            `[ResourceMonitor] ${dim} daemon grace: victim ${victimId} vanished during grace period, not killed (pressure=${stillUnderPressure})`,
          )
          await this.auditVictimVanished()
        }
      } else {
        // 压力已恢复且 victim 不在 scopes → 打日志即可，不写 comment
        const victimId = this.daemonGrace.victimSessionId!
        const victim = scopes.find((s) => s.sessionId === victimId)
        if (!victim) {
          this.callbacks.onLog?.(
            `[ResourceMonitor] ${dim} daemon grace: victim ${victimId} vanished during grace period, pressure recovered, not killed`,
          )
        }
      }
      this.daemonGrace = {
        interruptedAt: null,
        interruptedDimension: null,
        victimSessionId: null,
        victimTaskId: null,
        victimAgentId: null,
        runtimeType: null,
        interruptMetrics: null,
        interruptSustainedMs: null,
      }
      return
    }

    // 无 grace 状态，检查是否需要触发
    if (this.memoryPressureSince) {
      const sustainedMs = now - this.memoryPressureSince
      if (sustainedMs >= this.config.memorySustainedWindowMs) {
        const victim = await this.selectDaemonVictim('memory', scopes)
        if (victim) {
          await this.executeDaemonCircuitBreaker(victim, 'memory', now, false)
        }
      }
    }

    if (this.ioPressureSince && !this.daemonGrace.interruptedAt) {
      const sustainedMs = now - this.ioPressureSince
      if (sustainedMs >= this.config.ioSustainedWindowMs) {
        const victim = await this.selectDaemonVictim('io', scopes)
        if (victim) {
          const ioDelta = await this.computeVictimIoDelta(victim)
          await this.executeDaemonCircuitBreaker(victim, 'io', now, false, ioDelta)
        }
      }
    }
  }

  /** daemon 级选 victim */
  private async selectDaemonVictim(
    dimension: 'memory' | 'io',
    scopes: RuntimeResourceScope[],
  ): Promise<RuntimeResourceScope | null> {
    if (scopes.length === 0) return null

    let bestScope: RuntimeResourceScope | null = null
    let bestScore = -1

    for (const scope of scopes) {
      try {
        const stats = await scope.stats()
        let score = 0
        if (dimension === 'memory') {
          score = stats.memoryAnon
        } else {
          // IO delta 速率
          const state = this.sessionStates.get(scope.sessionId)
          const prevIo =
            state?.lastSample?.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0) ?? 0
          const currIo = stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
          score = Math.max(0, currIo - prevIo)
        }
        if (score > bestScore) {
          bestScore = score
          bestScope = scope
        }
      } catch {
        // skip
      }
    }

    return bestScope
  }

  /** 计算 victim 的 IO delta */
  private async computeVictimIoDelta(scope: RuntimeResourceScope): Promise<number> {
    try {
      const state = this.sessionStates.get(scope.sessionId)
      if (!state?.lastSample) return 0
      const stats = await scope.stats()
      return computeIoDelta(state.lastSample, { timestamp: Date.now(), stats })
    } catch {
      return 0
    }
  }

  /** daemon 级熔断执行 */
  private async executeDaemonCircuitBreaker(
    scope: RuntimeResourceScope,
    dimension: 'memory' | 'io',
    now: number,
    alreadyInterrupted: boolean,
    ioDelta?: number,
  ): Promise<void> {
    const sessionId = scope.sessionId
    const stats = await scope.stats()
    // 复用 checkDaemonPressure 中缓存的上一次成功采样值，避免冗余文件读和静默 0
    const memValue = this.lastDaemonPressure?.memory ?? 0
    const ioValue = this.lastDaemonPressure?.io ?? 0

    const metrics: Record<string, number | string> = {}
    if (dimension === 'memory') {
      metrics.daemonMemoryPressureFullAvg10 = memValue
      metrics.memoryPressureThreshold = this.config.memoryPressureThreshold
      metrics.victimAnonBytes = stats.memoryAnon
      const sustainedSince = this.memoryPressureSince ?? now
      metrics.sustainedMs = now - sustainedSince
    } else {
      metrics.daemonIoPressureFullAvg10 = ioValue
      metrics.ioPressureThreshold = this.config.ioPressureThreshold
      metrics.victimIoDeltaBytes = ioDelta ?? 0
      const sustainedSince = this.ioPressureSince ?? now
      metrics.sustainedMs = now - sustainedSince
    }

    const sustainedMs = Number(metrics.sustainedMs) || 0

    if (!alreadyInterrupted) {
      this.emitter.emit('circuit-breaker', {
        sessionId,
        dimension,
        action: 'interrupt',
        metrics,
        sustainedMs,
      })
      this.callbacks.onLog?.(
        `[ResourceMonitor] ${dimension} daemon pressure interrupt: session=${sessionId}`,
      )

      // Collection mode: push proposal instead of executing
      if (this.collectionMode) {
        // Capture daemon grace context for onAccepted
        const entry = this.registry.get(sessionId)
        const taskId = entry?.taskId ?? ''
        const agentId = entry?.agentId ?? ''
        const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
        const _ioDelta = ioDelta
        this.pendingProposals.push({
          sessionId,
          source: 'resource-monitor',
          dimension: dimension as ActionProposal['dimension'],
          action: 'interrupt',
          priority: 0,
          metrics: { ...metrics, sustainedMs },
          sustainedMs,
          onAccepted: () => {
            this.daemonGrace = {
              interruptedAt: now,
              interruptedDimension: dimension,
              victimSessionId: sessionId,
              victimTaskId: taskId,
              victimAgentId: agentId,
              runtimeType,
              interruptMetrics: metrics,
              interruptSustainedMs: sustainedMs,
              ioDeltaAtInterrupt: _ioDelta,
            }
          },
        })
        return
      }

      // 在 interrupt 之前缓存审计上下文（interrupt 可能触发 SDK 自关闭，清除 registry entry + scope）
      const entry = this.registry.get(sessionId)
      const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'

      this.daemonGrace = {
        interruptedAt: now,
        interruptedDimension: dimension,
        victimSessionId: sessionId,
        victimTaskId: entry?.taskId ?? null,
        victimAgentId: entry?.agentId ?? null,
        runtimeType,
        interruptMetrics: metrics,
        interruptSustainedMs: sustainedMs,
        ioDeltaAtInterrupt: ioDelta,
      }

      try {
        await this.registry.interrupt(sessionId)
      } catch {
        /* best-effort */
      }
      return
    }

    // kill
    this.emitter.emit('circuit-breaker', {
      sessionId,
      dimension,
      action: 'kill',
      metrics,
      sustainedMs,
    })
    this.callbacks.onLog?.(
      `[ResourceMonitor] ${dimension} daemon pressure kill: session=${sessionId}`,
    )

    // Collection mode: push proposal instead of executing
    if (this.collectionMode) {
      this.pendingProposals.push({
        sessionId,
        source: 'resource-monitor',
        dimension: dimension as ActionProposal['dimension'],
        action: 'kill',
        priority: 0,
        metrics: { ...metrics, sustainedMs },
        sustainedMs,
        onAccepted: async () => {
          if (!this.registry.beginClose(sessionId)) return
          let killSuccess = false
          try {
            await scope.kill()
            killSuccess = true
          } catch {
            /* best-effort */
          }
          const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
          const entry = this.registry.get(sessionId)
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
                killSuccess,
              })
              .catch(() => {
                /* best-effort */
              })
          }
          try {
            await this.registry.close(sessionId, { closeCause: 'resource_killed', dimension })
          } catch {
            /* best-effort */
          }
          this.sessionStates.delete(sessionId)
        },
      })
      return
    }

    if (!this.registry.beginClose(sessionId)) return
    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      /* best-effort */
    }

    const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
    const entry = this.registry.get(sessionId)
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
          killSuccess,
        })
        .catch(() => {
          /* best-effort */
        })
    }

    try {
      await this.registry.close(sessionId, { closeCause: 'resource_killed', dimension })
    } catch {
      /* best-effort */
    }
    this.sessionStates.delete(sessionId)
  }

  /** victim 在 daemon grace 期间消失 → 写审计 comment */
  private async auditVictimVanished(): Promise<void> {
    if (!this.callbacks.onAudit) return
    const taskId = this.daemonGrace.victimTaskId
    const sessionId = this.daemonGrace.victimSessionId
    const dim = this.daemonGrace.interruptedDimension
    if (!taskId || !sessionId || !dim) return

    await this.callbacks
      .onAudit({
        sessionId,
        taskId,
        agentId: this.daemonGrace.victimAgentId ?? '',
        runtimeType: this.daemonGrace.runtimeType ?? 'unknown',
        dimension: dim,
        metrics: this.daemonGrace.interruptMetrics ?? {},
        sustainedMs: this.daemonGrace.interruptSustainedMs ?? 0,
        action: 'victim-vanished',
      })
      .catch(() => {
        /* best-effort */
      })
  }

  // ─── per-session CPU/pids 监控 ────────────────────────────────

  private async checkPerSession(scopes: RuntimeResourceScope[], now: number): Promise<void> {
    const candidates: Array<{
      scope: RuntimeResourceScope
      state: SessionMonitorState
      cpuPercent: number
      throttling: boolean
      throttleRatio: number
      pidsRatio: number
      appendRate: number
    }> = []

    for (const scope of scopes) {
      try {
        const result = await this.sampleSession(scope, now)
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
      if (!this.collectionMode) {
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
    scope: RuntimeResourceScope,
    now: number,
  ): Promise<{
    scope: RuntimeResourceScope
    state: SessionMonitorState
    cpuPercent: number
    throttling: boolean
    throttleRatio: number
    pidsRatio: number
    appendRate: number
  } | null> {
    const sessionId = scope.sessionId
    let state = this.sessionStates.get(sessionId)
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
      this.sessionStates.set(sessionId, state)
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
    const throttling = isThrottlingGrowing(state.lastSample, currentSample)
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

    const result = { scope, state, cpuPercent, throttling, throttleRatio, pidsRatio, appendRate }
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
      this.emitter.emit('circuit-breaker', {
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
      if (this.collectionMode) {
        this.pendingProposals.push({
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
      return
    }

    // kill
    this.emitter.emit('circuit-breaker', {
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
    if (this.collectionMode) {
      this.pendingProposals.push({
        sessionId,
        source: 'resource-monitor',
        dimension: dimension as ActionProposal['dimension'],
        action: 'kill',
        priority: 0,
        metrics: { ...metrics, sustainedMs },
        sustainedMs,
        onAccepted: async () => {
          try {
            await this.doKill(scope, sessionId, dimension, metrics, sustainedMs)
          } catch {
            /* best-effort */
          }
        },
      })
      return
    }

    await this.doKill(scope, sessionId, dimension, metrics, sustainedMs)
  }

  /** 执行 kill 动作（audit + scope.kill + registry.close） */
  private async doKill(
    scope: RuntimeResourceScope,
    sessionId: string,
    dimension: CircuitBreakerDimension,
    metrics: Record<string, number | string>,
    sustainedMs: number,
  ): Promise<void> {
    if (!this.registry.beginClose(sessionId)) return
    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      /* best-effort */
    }

    const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
    const entry = this.registry.get(sessionId)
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
          killSuccess,
        })
        .catch(() => {
          /* best-effort */
        })
    }

    try {
      await this.registry.close(sessionId, { closeCause: 'resource_killed', dimension })
    } catch {
      /* best-effort */
    }
    this.sessionStates.delete(sessionId)
  }
}

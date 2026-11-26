/**
 * ResourceMonitor — session 资源监控 + 自动熔断
 *
 * 定时采样所有活跃 session 的 cgroup 指标，多维度检测异常，
 * 自动 interrupt → 300ms grace → runtime close → cgroup drain/hard-kill fallback → 写审计 comment。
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
import { readFile } from 'node:fs/promises'
import type { SessionRegistry } from '../session/registry'
import { buildCircuitBreakerNotice } from './circuit-breaker-notice'
import type { ActionProposal } from './coordinator'
import type { ResourceStats, RuntimeResourceScope } from './interface'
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

/** IO PSI 读取成功结果：同时给出 some 与 full（some 是主信号） */
export interface IoPsiReadOk {
  ok: true
  some: number
  full: number
}

export type IoPsiReadResult = IoPsiReadOk | PsiReadError

/** PSI 健康状态（暴露给 /api/daemon/status 和 CLI status） */
export interface PsiHealth {
  memory: 'unknown' | 'ok' | 'error' | 'unavailable'
  io: 'unknown' | 'ok' | 'error' | 'unavailable'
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
  sessionId: number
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

/** sessions 聚合压力 grace 状态（独立于 per-session） */
export interface CircuitBreakerEvent {
  sessionId: number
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
  sessionId: number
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
  sessions: SessionResourceSnapshot[]
}

export interface AuditInfo {
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: string
  dimension: CircuitBreakerDimension
  metrics: Record<string, number | string>
  sustainedMs: number
  action: 'kill'
  killSuccess?: boolean
  cleanupOutcome?: 'drained' | 'hard-kill-succeeded' | 'hard-kill-failed'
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
  /** CPU 高频输出判定阈值 (events/s)，默认 100 */
  cpuHighFreqAppendRate?: number
  memoryPressureThreshold?: number
  memorySustainedWindowMs?: number
  /** sessions 子树 io.pressure some avg10 触发阈值（%），默认 IO_SOME_PRESSURE_THRESHOLD */
  ioSomePressureThreshold?: number
  /** sessions 子树 io.pressure full avg10 触发阈值（%），默认 IO_FULL_PRESSURE_THRESHOLD */
  ioFullPressureThreshold?: number
  /** IO 压力持续多久触发熔断（ms），默认 IO_PRESSURE_SUSTAINED_MS */
  ioSustainedWindowMs?: number
  pidsMax?: number
  pidsThresholdRatio?: number
  /** 单轮采样耗时超过此阈值（ms）时打慢轮告警（观测采样成本/卡死）；默认 3000 */
  slowRoundLogMs?: number
  /**
   * sessions 聚合压力采样回调（依赖注入，用于测试可控性）。
   *
   * 不提供时默认从 cgroup 文件读 real PSI；测试可通过注入返回合成值。
   */
  getSessionsPressure?: () => Promise<{ memory: number; ioSome: number; ioFull: number }>
}

export interface ResourceMonitorCallbacks {
  onAudit?: (info: AuditInfo) => Promise<void>
  onLog?: (message: string) => void
  getRuntimeType?: (sessionId: number) => string
  /** interrupt 已执行时投递预警（Task 43445）；best-effort，不改 interrupt 结果。 */
  onInterrupt?: (info: {
    sessionId: number
    dimension: CircuitBreakerDimension
    notice: string
  }) => void
  /**
   * kill 的关闭尝试结束（成功或抛错）后回调；task/agent 来自关闭前捕获的 entry。
   * 只用于 Daemon 本地资源熔断恢复，best-effort。
   */
  onKilled?: (info: { sessionId: number; taskId: number; agentId: number }) => void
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

// ─── sessions 聚合 PSI 采样 ────────────────────────────────────────

async function readSessionsMemoryPressure(sessionsCgroupPath: string): Promise<PsiReadResult> {
  if (!sessionsCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'sessionsCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${sessionsCgroupPath}/memory.pressure`, 'utf-8')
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

async function readSessionsIoPressure(sessionsCgroupPath: string): Promise<IoPsiReadResult> {
  if (!sessionsCgroupPath) {
    return { ok: false, error: { code: 'EMPTY_PATH', message: 'sessionsCgroupPath is empty' } }
  }
  try {
    const content = await readFile(`${sessionsCgroupPath}/io.pressure`, 'utf-8')
    const someMatch = content.match(/some avg10=(\d+(?:\.\d+)?)/)
    const fullMatch = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    if (!someMatch || !fullMatch) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'missing some/full avg10 in io.pressure' },
      }
    }
    const some = parseFloat(someMatch[1])
    const full = parseFloat(fullMatch[1])
    if (Number.isNaN(some) || Number.isNaN(full)) {
      return {
        ok: false,
        error: { code: 'PARSE_ERROR', message: 'some/full avg10 is NaN in io.pressure' },
      }
    }
    return { ok: true, some, full }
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
  /** Direct-mode shutdowns own their 300ms grace instead of waiting for a later sample tick. */
  private readonly directShutdownSessionIds = new Set<number>()
  private readonly sessionStates = new Map<number, SessionMonitorState>()
  private running = false
  private readonly emitter = new EventEmitter()
  private readonly pressureCgroupPath: string
  private memoryPressureSince: number | null = null
  /** some / full 两条条件各自独立的持续窗口起点；一条掉线不继承另一条的时长 */
  private ioSomeSince: number | null = null
  private ioFullSince: number | null = null
  /** 本轮实际满窗的分支（some 优先）；null 表示尚未满窗 */
  private ioPressureTrigger: 'some' | 'full' | null = null
  /** PSI 错误追踪：key = "path:filename:errorCode" → 首次发生时间 */
  private readonly psiErrorKeys = new Map<string, number>()
  /** PSI 健康维度状态 */
  private psiHealth: {
    memory: 'unknown' | 'ok' | 'error' | 'unavailable'
    io: 'unknown' | 'ok' | 'error' | 'unavailable'
  } = {
    memory: process.platform === 'linux' ? 'unknown' : 'unavailable',
    io: process.platform === 'linux' ? 'unknown' : 'unavailable',
  }
  /** 最近一次成功采样的 sessions pressure 值（供熔断审计复用，避免失败转 0） */
  private lastSessionsPressure: { memory: number; ioSome: number; ioFull: number } | null = null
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
    this.pressureCgroupPath = resourceGuard.sessionsCgroupPath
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

  // ─── sessions 聚合内存/IO 监控 ─────────────────────────────────

  private async checkDaemonPressure(now: number): Promise<void> {
    if (process.platform !== 'linux') return
    const { memory, io } = await this.readSessionsPressure()

    // 内存压力
    if (memory.ok) {
      this.trackPsiSuccess('memory')
      this.lastSessionsPressure = this.lastSessionsPressure ?? { memory: 0, ioSome: 0, ioFull: 0 }
      this.lastSessionsPressure.memory = memory.value
      if (memory.value >= this.config.memoryPressureThreshold) {
        if (!this.memoryPressureSince) this.memoryPressureSince = now
      } else {
        this.memoryPressureSince = null
      }
    } else {
      this.trackPsiError('memory', memory.error)
      this.memoryPressureSince = null
    }

    // IO 压力：some / full 各自独立计时，任一自身连续满窗才触发；掉线不续另一条的时长
    if (io.ok) {
      this.trackPsiSuccess('io')
      this.lastSessionsPressure = this.lastSessionsPressure ?? { memory: 0, ioSome: 0, ioFull: 0 }
      this.lastSessionsPressure.ioSome = io.some
      this.lastSessionsPressure.ioFull = io.full
      if (io.some >= this.config.ioSomePressureThreshold) {
        if (!this.ioSomeSince) this.ioSomeSince = now
      } else {
        this.ioSomeSince = null
      }
      if (io.full >= this.config.ioFullPressureThreshold) {
        if (!this.ioFullSince) this.ioFullSince = now
      } else {
        this.ioFullSince = null
      }
      // 同一轮两条都满窗时 some 优先，只触发一次；触发后由 execute 统一清空两个窗口
      const someReady =
        this.ioSomeSince !== null && now - this.ioSomeSince >= this.config.ioSustainedWindowMs
      const fullReady =
        this.ioFullSince !== null && now - this.ioFullSince >= this.config.ioSustainedWindowMs
      this.ioPressureTrigger = someReady ? 'some' : fullReady ? 'full' : null
    } else {
      this.trackPsiError('io', io.error)
      this.ioSomeSince = null
      this.ioFullSince = null
      this.ioPressureTrigger = null
    }
  }

  /** 记录 PSI 读取成功，如有恢复则打 info */
  private trackPsiSuccess(dimension: PsiDimension): void {
    if (this.psiHealth[dimension] === 'error') {
      const filename = dimension === 'memory' ? 'memory.pressure' : 'io.pressure'
      this.callbacks.onLog?.(
        `[ResourceMonitor] PSI ${dimension} reading recovered (${this.pressureCgroupPath}/${filename})`,
      )
    }
    this.psiHealth[dimension] = 'ok'
    // 清理该维度的所有错误 key
    const prefix = `${this.pressureCgroupPath}:${dimension === 'memory' ? 'memory.pressure' : 'io.pressure'}:`
    for (const key of this.psiErrorKeys.keys()) {
      if (key.startsWith(prefix)) this.psiErrorKeys.delete(key)
    }
  }

  /** 记录 PSI 读取失败，首次或错误变化时才告警 */
  private trackPsiError(dimension: PsiDimension, error: { code: string; message: string }): void {
    const filename = dimension === 'memory' ? 'memory.pressure' : 'io.pressure'
    const key = `${this.pressureCgroupPath}:${filename}:${error.code}`

    if (!this.psiErrorKeys.has(key)) {
      this.psiErrorKeys.set(key, Date.now())
      this.callbacks.onLog?.(
        `[ResourceMonitor] PSI ${dimension} reading failed: ` +
          `path=${this.pressureCgroupPath}/${filename} ` +
          `error=${error.code}: ${error.message}`,
      )
    }
    this.psiHealth[dimension] = 'error'
  }

  /** 暴露 PSI 健康状态（供 /api/daemon/status 使用） */
  getPsiHealth(): PsiHealth {
    return {
      memory: this.psiHealth.memory,
      io: this.psiHealth.io,
      path: this.pressureCgroupPath,
    }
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

  /** 读 sessions 聚合压力（优先用注入回调，fallback 到 cgroup 文件） */
  private async readSessionsPressure(): Promise<{
    memory: PsiReadResult
    io: IoPsiReadResult
  }> {
    if (this.config.getSessionsPressure) {
      const result = await this.config.getSessionsPressure()
      return {
        memory: { ok: true, value: result.memory },
        io: { ok: true, some: result.ioSome, full: result.ioFull },
      }
    }
    return {
      memory: await readSessionsMemoryPressure(this.pressureCgroupPath),
      io: await readSessionsIoPressure(this.pressureCgroupPath),
    }
  }

  private async checkDaemonGrace(scopes: RuntimeResourceScope[], now: number): Promise<void> {
    // 无 grace 状态，检查是否需要触发
    if (this.memoryPressureSince) {
      const sustainedMs = now - this.memoryPressureSince
      if (sustainedMs >= this.config.memorySustainedWindowMs) {
        const victim = await this.selectSessionsVictim('memory', scopes)
        if (victim) {
          await this.executeSessionsCircuitBreaker(victim, 'memory', now)
        }
      }
    }

    // ioPressureTrigger 只在该分支自身满窗时置位，这里不再重复判断时长
    if (this.ioPressureTrigger) {
      const victim = await this.selectSessionsVictim('io', scopes)
      if (victim) {
        await this.executeSessionsCircuitBreaker(victim, 'io', now)
      }
    }
  }

  private resetPressureWindow(dimension: 'memory' | 'io'): void {
    if (dimension === 'memory') {
      this.memoryPressureSince = null
    } else {
      this.ioSomeSince = null
      this.ioFullSince = null
      this.ioPressureTrigger = null
    }
  }

  /** 从 sessions 压力域中选择可归因 victim */
  private async selectSessionsVictim(
    dimension: 'memory' | 'io',
    scopes: RuntimeResourceScope[],
  ): Promise<RuntimeResourceScope | null> {
    if (scopes.length === 0) return null

    let bestScope: RuntimeResourceScope | null = null
    let bestScore = -1

    for (const scope of scopes) {
      if (this.directShutdownSessionIds.has(scope.sessionId)) continue
      try {
        const stats = await scope.stats()
        let score = 0
        if (dimension === 'memory') {
          score = stats.memoryAnon
        } else {
          // victim 用会话自己的 io.pressure some（内核侧口径），与触发信号一致
          score = stats.ioPressure.some.avg10
        }
        if (score > bestScore) {
          bestScore = score
          bestScope = scope
        }
      } catch {
        // skip
      }
    }

    return bestScore > 0 ? bestScope : null
  }

  /** sessions 聚合压力熔断执行 */
  private async executeSessionsCircuitBreaker(
    scope: RuntimeResourceScope,
    dimension: 'memory' | 'io',
    now: number,
  ): Promise<void> {
    const sessionId = scope.sessionId
    const stats = await scope.stats()
    // 复用 checkDaemonPressure 中缓存的上一次成功采样值，避免冗余文件读和静默 0
    const memValue = this.lastSessionsPressure?.memory ?? 0
    const ioSomeValue = this.lastSessionsPressure?.ioSome ?? 0
    const ioFullValue = this.lastSessionsPressure?.ioFull ?? 0

    const metrics: Record<string, number | string> = {}
    if (dimension === 'memory') {
      metrics.sessionsMemoryPressureFullAvg10 = memValue
      metrics.memoryPressureThreshold = this.config.memoryPressureThreshold
      metrics.victimAnonBytes = stats.memoryAnon
      const sustainedSince = this.memoryPressureSince ?? now
      metrics.sustainedMs = now - sustainedSince
    } else {
      metrics.sessionsIoPressureSomeAvg10 = ioSomeValue
      metrics.sessionsIoPressureFullAvg10 = ioFullValue
      metrics.ioSomePressureThreshold = this.config.ioSomePressureThreshold
      metrics.ioFullPressureThreshold = this.config.ioFullPressureThreshold
      const trigger = this.ioPressureTrigger ?? 'some'
      metrics.ioPressureTrigger = trigger
      metrics.victimIoPressureSomeAvg10 = stats.ioPressure.some.avg10
      const sustainedSince = trigger === 'some' ? this.ioSomeSince : this.ioFullSince
      metrics.sustainedMs = now - (sustainedSince ?? now)
    }

    const sustainedMs = Number(metrics.sustainedMs) || 0

    // A confirmed aggregate-pressure victim is a single close action. In coordinator mode,
    // the coordinator owns interrupt → 300ms → close; direct mode mirrors that sequence.
    this.emitter.emit('circuit-breaker', {
      sessionId,
      dimension,
      action: 'interrupt',
      metrics,
      sustainedMs,
    })
    this.emitter.emit('circuit-breaker', {
      sessionId,
      dimension,
      action: 'kill',
      metrics,
      sustainedMs,
    })
    this.callbacks.onLog?.(
      `[ResourceMonitor] ${dimension} sessions pressure kill: session=${sessionId}`,
    )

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
          this.resetPressureWindow(dimension)
          await this.doKill(sessionId, dimension, metrics, sustainedMs)
        },
      })
      return
    }

    this.resetPressureWindow(dimension)
    try {
      await this.registry.interrupt(sessionId)
    } catch {
      /* best-effort */
    }
    this.scheduleDirectShutdown(sessionId, dimension, metrics, sustainedMs)
  }

  private scheduleDirectShutdown(
    sessionId: number,
    dimension: 'memory' | 'io',
    metrics: Record<string, number | string>,
    sustainedMs: number,
  ): void {
    if (this.directShutdownSessionIds.has(sessionId)) return
    this.directShutdownSessionIds.add(sessionId)
    setTimeout(() => {
      void this.doKill(sessionId, dimension, metrics, sustainedMs).finally(() => {
        this.directShutdownSessionIds.delete(sessionId)
      })
    }, 300).unref?.()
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
      const notice = buildCircuitBreakerNotice({
        dimension,
        metrics,
        sustainedMs,
        action: 'interrupt',
      })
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
            await this.doKill(sessionId, dimension, metrics, sustainedMs)
          } catch {
            /* best-effort */
          }
        },
      })
      return
    }

    await this.doKill(sessionId, dimension, metrics, sustainedMs)
  }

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

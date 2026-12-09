/**
 * resource-monitor 契约类型
 *
 * 资源监控对外的全部类型（配置、回调、事件、快照、审计）与两个检测域的内部状态类型。
 * 这里只放类型：采集/计量原语在 resource-metrics.ts，编排与公共入口在 resource-monitor.ts。
 */

import type { ActionProposal } from './coordinator'
import type { ResourceStats, RuntimeResourceScope } from './interface'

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
export interface DimensionGraceState {
  interruptedAt: number | null
  wasInterrupted: boolean
}

/** session 监控状态（per-dimension 隔离） */
export interface SessionMonitorState {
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

/** 壳提供给检测域的协作面：事件、proposal 收集、kill 处置 */
export interface MonitorHost {
  emit(event: CircuitBreakerEvent): void
  isCollecting(): boolean
  propose(proposal: ActionProposal): void
  kill(
    sessionId: number,
    dimension: CircuitBreakerDimension,
    metrics: Record<string, number | string>,
    sustainedMs: number,
  ): Promise<void>
}

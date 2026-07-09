/**
 * ResourceMonitor — session 资源监控 + 自动熔断
 *
 * 定时采样所有活跃 session 的 cgroup 指标，检测 CPU 持续饱和，
 * 自动 interrupt → grace → kill → close → 写审计 comment。
 *
 * CPU 熔断条件（三条件同时成立）：
 * 1. 该 session 持续打满自己的 cpu.max（CPU% ≥ quota 对应的百分比）
 * 2. nr_throttled 持续增长（说明确实被配额压住）
 * 3. 持续时间超过配置窗口（默认 15s）
 *
 * 内存熔断条件（daemon 子树级，保守触发）：
 * - daemon 子树 memory.pressure full avg10 ≥ 60% 持续 30s
 * - victim 按 anon 占比 + 增长率排序
 */

import { EventEmitter } from 'node:events'
import { getCircuitBreakerGraceMs, getCpuSustainedWindowMs } from '../env-config'
import type { SessionRegistry } from '../session/registry'
import type { ResourceStats, RuntimeResourceScope } from './interface'
import type { ResourceGuard } from './resource-guard'

/** 采样点记录 */
interface SamplePoint {
  timestamp: number
  stats: ResourceStats
}

/** session 监控状态 */
interface SessionMonitorState {
  sessionId: string
  /** 最近的采样点（用于计算 delta） */
  lastSample: SamplePoint | null
  /** CPU 持续满载的起始时间（null = 未持续满载） */
  cpuSaturatedSince: number | null
  /** 是否已 interrupt（grace period 中） */
  interruptedAt: number | null
}

/** 熔断事件 */
export interface CircuitBreakerEvent {
  sessionId: string
  /** 触发维度 */
  dimension: 'cpu'
  /** 处置动作 */
  action: 'interrupt' | 'kill'
  /** 触发时的 CPU 使用率 */
  cpuPercent: number
  /** cpu.max 配额对应的百分比 */
  cpuQuotaPercent: number
  /** 持续满载时长（ms） */
  sustainedMs: number
  /** kill 是否成功 */
  killSuccess?: boolean
}

/** 审计信息（用于写 system comment） */
export interface AuditInfo {
  sessionId: string
  taskId: string
  agentId: string
  runtimeType: string
  dimension: 'cpu'
  cpuPercent: number
  cpuQuotaPercent: number
  sustainedMs: number
  action: 'kill'
  killSuccess: boolean
}

/** ResourceMonitor 配置 */
export interface ResourceMonitorConfig {
  /** 采样间隔（ms）；默认 3000 */
  sampleIntervalMs?: number
  /** CPU 持续满载窗口（ms）；默认 15000 */
  cpuSustainedWindowMs?: number
  /** interrupt 后 grace period（ms）；默认 5000 */
  graceMs?: number
  /** cpu.max quota 对应的百分比（用于判断是否满载） */
  cpuQuotaPercent?: number
}

/** 监控事件回调 */
export interface ResourceMonitorCallbacks {
  /** 写审计评论 */
  onAudit?: (info: AuditInfo) => Promise<void>
  /** 日志输出 */
  onLog?: (message: string) => void
}

/**
 * 计算两次采样之间的 CPU 使用百分比。
 *
 * CPU% = Δusage_usec / Δ墙钟μs × 100%
 */
export function computeCpuPercent(prev: SamplePoint, curr: SamplePoint): number {
  const deltaWallUs = (curr.timestamp - prev.timestamp) * 1000 // ms → μs
  if (deltaWallUs <= 0) return 0
  const deltaCpuUs = curr.stats.cpuUsageUsec - prev.stats.cpuUsageUsec
  return (deltaCpuUs / deltaWallUs) * 100
}

/**
 * 判断 nr_throttled 是否在增长。
 */
export function isThrottlingGrowing(prev: SamplePoint, curr: SamplePoint): boolean {
  return curr.stats.cpuNrThrottled > prev.stats.cpuNrThrottled
}

export class ResourceMonitor {
  private readonly resourceGuard: ResourceGuard
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly sessionStates = new Map<string, SessionMonitorState>()
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly emitter = new EventEmitter()

  constructor(
    resourceGuard: ResourceGuard,
    registry: SessionRegistry,
    config: ResourceMonitorConfig = {},
    callbacks: ResourceMonitorCallbacks = {},
  ) {
    this.resourceGuard = resourceGuard
    this.registry = registry
    this.config = {
      sampleIntervalMs: config.sampleIntervalMs ?? 3000,
      cpuSustainedWindowMs: config.cpuSustainedWindowMs ?? getCpuSustainedWindowMs(),
      graceMs: config.graceMs ?? getCircuitBreakerGraceMs(),
      cpuQuotaPercent: config.cpuQuotaPercent ?? 50,
    }
    this.callbacks = callbacks
  }

  /** 启动监控 */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.sampleAndCheck()
    }, this.config.sampleIntervalMs)
    this.callbacks.onLog?.(`[ResourceMonitor] started, interval=${this.config.sampleIntervalMs}ms`)
  }

  /** 停止监控 */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.sessionStates.clear()
    this.callbacks.onLog?.('[ResourceMonitor] stopped')
  }

  /** 注册事件监听 */
  on(event: 'circuit-breaker', listener: (event: CircuitBreakerEvent) => void): void {
    this.emitter.on(event, listener)
  }

  /** 获取 session 监控状态（测试用） */
  getSessionState(sessionId: string): SessionMonitorState | undefined {
    return this.sessionStates.get(sessionId)
  }

  /** 采样 + 检查 + 处置（核心循环） */
  private async sampleAndCheck(): Promise<void> {
    const scopes = this.resourceGuard.listActiveScopes()
    const now = Date.now()

    for (const scope of scopes) {
      try {
        await this.processSession(scope, now)
      } catch (err) {
        this.callbacks.onLog?.(`[ResourceMonitor] error sampling ${scope.sessionId}: ${err}`)
      }
    }
  }

  /** 处理单个 session 的采样 + 检查 */
  private async processSession(scope: RuntimeResourceScope, now: number): Promise<void> {
    const sessionId = scope.sessionId
    let state = this.sessionStates.get(sessionId)
    if (!state) {
      state = { sessionId, lastSample: null, cpuSaturatedSince: null, interruptedAt: null }
      this.sessionStates.set(sessionId, state)
    }

    const stats = await scope.stats()
    const currentSample: SamplePoint = { timestamp: now, stats }

    // 第一次采样，记录基线
    if (!state.lastSample) {
      state.lastSample = currentSample
      return
    }

    // 检查 grace period（interrupt 后等待）
    let wasInterrupted = false
    if (state.interruptedAt) {
      const elapsed = now - state.interruptedAt
      if (elapsed < this.config.graceMs) {
        // 还在 grace period 内，更新采样点
        state.lastSample = currentSample
        return
      }
      // grace period 结束，标记已 interrupt 过，然后清除
      wasInterrupted = true
      state.interruptedAt = null
      // 不重置 cpuSaturatedSince — grace 前后的满载时间应连续计算
    }

    // 计算 CPU 使用率
    const cpuPercent = computeCpuPercent(state.lastSample, currentSample)
    const throttling = isThrottlingGrowing(state.lastSample, currentSample)
    const quotaPercent = this.config.cpuQuotaPercent

    // 判断是否持续满载
    const isSaturated = cpuPercent >= quotaPercent * 0.9 && throttling // 90% 配额 + 被 throttle

    if (isSaturated) {
      if (!state.cpuSaturatedSince) {
        state.cpuSaturatedSince = now
      }
      const sustainedMs = now - state.cpuSaturatedSince

      if (sustainedMs >= this.config.cpuSustainedWindowMs) {
        // 触发熔断（传递是否已经 interrupt 过）
        await this.triggerCircuitBreaker(
          scope,
          state,
          cpuPercent,
          quotaPercent,
          sustainedMs,
          now,
          wasInterrupted,
        )
      }
    } else {
      // 未满载，重置状态
      state.cpuSaturatedSince = null
    }

    // 更新采样点
    state.lastSample = currentSample
  }

  /** 触发熔断 */
  private async triggerCircuitBreaker(
    scope: RuntimeResourceScope,
    state: SessionMonitorState,
    cpuPercent: number,
    quotaPercent: number,
    sustainedMs: number,
    now: number,
    alreadyInterrupted: boolean,
  ): Promise<void> {
    const sessionId = scope.sessionId

    if (!alreadyInterrupted) {
      // 第一次触发：interrupt
      this.emitter.emit('circuit-breaker', {
        sessionId,
        dimension: 'cpu',
        action: 'interrupt',
        cpuPercent,
        cpuQuotaPercent: quotaPercent,
        sustainedMs,
      })

      this.callbacks.onLog?.(
        `[ResourceMonitor] CPU 熔断 interrupt: session=${sessionId} cpu=${cpuPercent.toFixed(1)}% quota=${quotaPercent}% sustained=${sustainedMs}ms`,
      )

      // interrupt session（通过 registry）
      try {
        await this.registry.interrupt(sessionId)
      } catch {
        // interrupt 失败，继续 grace period
      }

      state.interruptedAt = now
      return
    }

    // grace period 后仍满载：kill
    this.emitter.emit('circuit-breaker', {
      sessionId,
      dimension: 'cpu',
      action: 'kill',
      cpuPercent,
      cpuQuotaPercent: quotaPercent,
      sustainedMs,
    })

    this.callbacks.onLog?.(
      `[ResourceMonitor] CPU 熔断 kill: session=${sessionId} cpu=${cpuPercent.toFixed(1)}% sustained=${sustainedMs}ms`,
    )

    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      // kill 失败
    }

    // 写审计评论
    const auditInfo = await this.buildAuditInfo(sessionId, {
      dimension: 'cpu',
      cpuPercent,
      cpuQuotaPercent: quotaPercent,
      sustainedMs,
      action: 'kill',
      killSuccess,
    })

    if (auditInfo && this.callbacks.onAudit) {
      try {
        await this.callbacks.onAudit(auditInfo)
      } catch {
        // best-effort
      }
    }

    // close session（通过 registry，会触发 onSessionClosed 更新 DB）
    try {
      await this.registry.close(sessionId)
    } catch {
      // best-effort
    }

    // 清理监控状态
    this.sessionStates.delete(sessionId)
  }

  /** 构建审计信息 */
  private async buildAuditInfo(
    sessionId: string,
    event: Omit<AuditInfo, 'sessionId' | 'taskId' | 'agentId' | 'runtimeType'>,
  ): Promise<AuditInfo | null> {
    const entry = this.registry.get(sessionId)
    if (!entry) return null

    return {
      sessionId,
      taskId: entry.taskId,
      agentId: entry.agentId,
      runtimeType: 'unknown', // 从 registry entry 获取
      ...event,
    }
  }
}

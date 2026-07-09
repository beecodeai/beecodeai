/**
 * ResourceMonitor — session 资源监控 + 自动熔断
 *
 * 定时采样所有活跃 session 的 cgroup 指标，多维度检测异常，
 * 自动 interrupt → grace → kill → close → 写审计 comment。
 *
 * 监控维度：
 * - CPU：持续打满配额 + throttling 增长 → interrupt → kill（选 top consumer）
 * - 内存：daemon 子树 memory.pressure full avg10 ≥ 阈值持续 N 秒 → 选 anon 最大 victim → kill
 * - IO：daemon 子树 io.pressure full avg10 ≥ 阈值持续 N 秒 → 选 IO 最大 victim → kill
 * - pids：pids.current / pids.max ≥ 90% → interrupt → kill
 *
 * CPU 熔断条件（三条件同时成立）：
 * 1. 该 session CPU% 持续 ≥ 实际 cpu.max 配额的 90%
 * 2. nr_throttled 持续增长（说明确实被配额压住）
 * 3. 持续时间超过配置窗口（默认 15s）
 *
 * CPU top consumer：
 * - 一轮采样后统一排序，选 CPU delta 最大的 session 处置
 * - 不逐个处置，避免同时杀多个
 *
 * 注意：不使用 lastActiveAt 判断 turn 是否停滞，因为该字段不由 buffer output 更新。
 * TODO: 接入真实 buffer append 时间信号后再启用 turn 收敛判定。
 */

import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import {
  getCircuitBreakerGraceMs,
  getCpuSustainedWindowMs,
  getResourceMonitorIntervalMs,
} from '../env-config'
import type { SessionRegistry } from '../session/registry'
import type { ResourceStats, RuntimeResourceScope } from './interface'
import type { ResourceGuard } from './resource-guard'

// ─── 类型定义 ──────────────────────────────────────────────────────

/** 触发维度 */
export type CircuitBreakerDimension = 'cpu' | 'memory' | 'io' | 'pids'

/** 采样点记录 */
export interface SamplePoint {
  timestamp: number
  stats: ResourceStats
}

/** session 监控状态 */
interface SessionMonitorState {
  sessionId: string
  lastSample: SamplePoint | null
  /** 各维度持续异常的起始时间 */
  saturatedSince: Record<CircuitBreakerDimension, number | null>
  /** per-session 是否已 interrupt（grace period 中） */
  interruptedAt: number | null
  /** 触发 interrupt 的维度 */
  interruptedDimension: CircuitBreakerDimension | null
  /** 已 interrupt 过（grace 结束后仍为 true，直到维度恢复正常） */
  wasInterrupted: boolean
}

/** daemon 级 grace 状态（独立于 per-session） */
interface DaemonGraceState {
  /** daemon 级 interrupt 时间 */
  interruptedAt: number | null
  /** daemon 级触发维度 */
  interruptedDimension: 'memory' | 'io' | null
  /** daemon 级 interrupt 的 victim sessionId */
  victimSessionId: string | null
}

/** 熔断事件 */
export interface CircuitBreakerEvent {
  sessionId: string
  dimension: CircuitBreakerDimension
  action: 'interrupt' | 'kill'
  metrics: Record<string, number | string>
  sustainedMs: number
  killSuccess?: boolean
}

/** 审计信息（用于写 system comment） */
export interface AuditInfo {
  sessionId: string
  taskId: string
  agentId: string
  runtimeType: string
  dimension: CircuitBreakerDimension
  metrics: Record<string, number | string>
  sustainedMs: number
  action: 'kill'
  killSuccess: boolean
}

/** ResourceMonitor 配置 */
export interface ResourceMonitorConfig {
  sampleIntervalMs?: number
  graceMs?: number
  // ─── CPU ───
  cpuSustainedWindowMs?: number
  /** session cpu.max 配额对应的核数（从 cgroup cpu.max 解析） */
  cpuMaxQuotaCores?: number
  /** CPU 满载阈值（占 cpuMaxQuotaCores 的比例，0-1）；默认 0.9 */
  cpuSaturationRatio?: number
  /** CPU 输出停滞判定阈值（ms）；默认 30000 */
  cpuOutputStallMs?: number
  // ─── 内存 ───
  memoryPressureThreshold?: number
  memorySustainedWindowMs?: number
  // ─── IO ───
  ioPressureThreshold?: number
  ioSustainedWindowMs?: number
  // ─── pids ───
  pidsMax?: number
  pidsThresholdRatio?: number
}

/** 监控事件回调 */
export interface ResourceMonitorCallbacks {
  onAudit?: (info: AuditInfo) => Promise<void>
  onLog?: (message: string) => void
  /** 获取 session 的 runtimeType（从 DB 查） */
  getRuntimeType?: (sessionId: string) => string
}

// ─── 纯函数 ────────────────────────────────────────────────────────

/**
 * 计算两次采样之间的 CPU 使用百分比。
 * CPU% = Δusage_usec / Δ墙钟μs × 100%
 */
export function computeCpuPercent(prev: SamplePoint, curr: SamplePoint): number {
  const deltaWallUs = (curr.timestamp - prev.timestamp) * 1000
  if (deltaWallUs <= 0) return 0
  const deltaCpuUs = curr.stats.cpuUsageUsec - prev.stats.cpuUsageUsec
  return (deltaCpuUs / deltaWallUs) * 100
}

/** 判断 nr_throttled 是否在增长 */
export function isThrottlingGrowing(prev: SamplePoint, curr: SamplePoint): boolean {
  return curr.stats.cpuNrThrottled > prev.stats.cpuNrThrottled
}

/**
 * 计算 IO 字节速率（bytes/sec）。
 */
export function computeIoRate(prev: SamplePoint, curr: SamplePoint): number {
  const deltaSec = (curr.timestamp - prev.timestamp) / 1000
  if (deltaSec <= 0) return 0
  const prevIo = prev.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  const currIo = curr.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
  return (currIo - prevIo) / deltaSec
}

// ─── daemon 级系统采样 ──────────────────────────────────────────────

async function readDaemonMemoryPressure(daemonCgroupPath: string): Promise<number> {
  try {
    const content = await readFile(`${daemonCgroupPath}/memory.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    return match ? parseFloat(match[1]) : 0
  } catch {
    return 0
  }
}

async function readDaemonIoPressure(daemonCgroupPath: string): Promise<number> {
  try {
    const content = await readFile(`${daemonCgroupPath}/io.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    return match ? parseFloat(match[1]) : 0
  } catch {
    return 0
  }
}

// ─── ResourceMonitor ───────────────────────────────────────────────

export class ResourceMonitor {
  private readonly resourceGuard: ResourceGuard
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly sessionStates = new Map<string, SessionMonitorState>()
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly emitter = new EventEmitter()
  private readonly daemonCgroupPath: string
  private memoryPressureSince: number | null = null
  private ioPressureSince: number | null = null
  /** daemon 级 grace 状态（独立于 per-session） */
  private daemonGrace: DaemonGraceState = {
    interruptedAt: null,
    interruptedDimension: null,
    victimSessionId: null,
  }

  constructor(
    resourceGuard: ResourceGuard,
    registry: SessionRegistry,
    config: ResourceMonitorConfig = {},
    callbacks: ResourceMonitorCallbacks = {},
  ) {
    this.resourceGuard = resourceGuard
    this.registry = registry
    this.config = {
      sampleIntervalMs: config.sampleIntervalMs ?? getResourceMonitorIntervalMs(),
      graceMs: config.graceMs ?? getCircuitBreakerGraceMs(),
      cpuSustainedWindowMs: config.cpuSustainedWindowMs ?? getCpuSustainedWindowMs(),
      cpuMaxQuotaCores: config.cpuMaxQuotaCores ?? 0,
      cpuSaturationRatio: config.cpuSaturationRatio ?? 0.9,
      cpuOutputStallMs: config.cpuOutputStallMs ?? 30_000,
      memoryPressureThreshold: config.memoryPressureThreshold ?? 60,
      memorySustainedWindowMs: config.memorySustainedWindowMs ?? 30_000,
      ioPressureThreshold: config.ioPressureThreshold ?? 60,
      ioSustainedWindowMs: config.ioSustainedWindowMs ?? 30_000,
      pidsMax: config.pidsMax ?? 512,
      pidsThresholdRatio: config.pidsThresholdRatio ?? 0.9,
    }
    this.callbacks = callbacks
    this.daemonCgroupPath = resourceGuard.daemonCgroupPath
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.sampleAndCheck()
    }, this.config.sampleIntervalMs)
    this.callbacks.onLog?.(`[ResourceMonitor] started, interval=${this.config.sampleIntervalMs}ms`)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.sessionStates.clear()
    this.memoryPressureSince = null
    this.ioPressureSince = null
    this.daemonGrace = { interruptedAt: null, interruptedDimension: null, victimSessionId: null }
    this.callbacks.onLog?.('[ResourceMonitor] stopped')
  }

  on(event: 'circuit-breaker', listener: (event: CircuitBreakerEvent) => void): void {
    this.emitter.on(event, listener)
  }

  /** 获取 session 监控状态（测试用） */
  getSessionState(sessionId: string): SessionMonitorState | undefined {
    return this.sessionStates.get(sessionId)
  }

  // ─── 核心循环 ──────────────────────────────────────────────────

  private async sampleAndCheck(): Promise<void> {
    const scopes = this.resourceGuard.listActiveScopes()
    const now = Date.now()

    // 1. daemon 级采样 + 处置
    await this.checkDaemonPressure(now)

    // 2. daemon 级 grace 检查
    await this.checkDaemonGrace(scopes, now)

    // 3. per-session 采样 + CPU/pids 检查
    await this.checkPerSession(scopes, now)
  }

  // ─── daemon 级内存/IO 监控 ─────────────────────────────────────

  private async checkDaemonPressure(now: number): Promise<void> {
    const memPressure = await readDaemonMemoryPressure(this.daemonCgroupPath)
    const ioPressure = await readDaemonIoPressure(this.daemonCgroupPath)

    if (memPressure >= this.config.memoryPressureThreshold) {
      if (!this.memoryPressureSince) this.memoryPressureSince = now
    } else {
      this.memoryPressureSince = null
    }

    if (ioPressure >= this.config.ioPressureThreshold) {
      if (!this.ioPressureSince) this.ioPressureSince = now
    } else {
      this.ioPressureSince = null
    }
  }

  /** daemon 级 grace 检查 + 触发 */
  private async checkDaemonGrace(scopes: RuntimeResourceScope[], now: number): Promise<void> {
    // 检查 daemon 级 grace
    if (this.daemonGrace.interruptedAt) {
      const elapsed = now - this.daemonGrace.interruptedAt
      if (elapsed < this.config.graceMs) return // 还在 grace 中

      // grace 结束，检查是否仍异常
      const dim = this.daemonGrace.interruptedDimension!
      const stillUnderPressure =
        dim === 'memory' ? this.memoryPressureSince !== null : this.ioPressureSince !== null

      if (stillUnderPressure) {
        // 仍异常 → kill（找原来的 victim 或新的 top）
        const victim = await this.selectDaemonVictim(dim, scopes)
        if (victim) {
          await this.executeDaemonCircuitBreaker(victim, dim, now, true)
        }
      }
      // 无论是否仍异常，都清除 grace 状态
      this.daemonGrace = { interruptedAt: null, interruptedDimension: null, victimSessionId: null }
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

    if (this.ioPressureSince) {
      const sustainedMs = now - this.ioPressureSince
      if (sustainedMs >= this.config.ioSustainedWindowMs) {
        // 只在没有其他 daemon grace 时触发
        if (!this.daemonGrace.interruptedAt) {
          const victim = await this.selectDaemonVictim('io', scopes)
          if (victim) {
            await this.executeDaemonCircuitBreaker(victim, 'io', now, false)
          }
        }
      }
    }
  }

  /** daemon 级选 victim（按维度排序） */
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
          // 按 anon 排序
          score = stats.memoryAnon
        } else {
          // 按 IO delta 速率排序（用上次采样的累计值计算 delta）
          const state = this.sessionStates.get(scope.sessionId)
          const prevIo =
            state?.lastSample?.stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0) ?? 0
          const currIo = stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
          score = Math.max(0, currIo - prevIo) // delta，不是累计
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

  /** daemon 级熔断执行 */
  private async executeDaemonCircuitBreaker(
    scope: RuntimeResourceScope,
    dimension: 'memory' | 'io',
    now: number,
    alreadyInterrupted: boolean,
  ): Promise<void> {
    const sessionId = scope.sessionId

    // 构建指标（包含 PSI 值、阈值、victim 信息）
    const stats = await scope.stats()
    const metrics: Record<string, number | string> = {}
    if (dimension === 'memory') {
      metrics.daemonMemoryPressureFullAvg10 = await readDaemonMemoryPressure(this.daemonCgroupPath)
      metrics.memoryPressureThreshold = this.config.memoryPressureThreshold
      metrics.victimAnonBytes = stats.memoryAnon
      const sustainedSince = this.memoryPressureSince ?? now
      metrics.sustainedMs = now - sustainedSince
    } else {
      metrics.daemonIoPressureFullAvg10 = await readDaemonIoPressure(this.daemonCgroupPath)
      metrics.ioPressureThreshold = this.config.ioPressureThreshold
      metrics.victimIoDeltaBytes = stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
      const sustainedSince = this.ioPressureSince ?? now
      metrics.sustainedMs = now - sustainedSince
    }

    const sustainedMs = Number(metrics.sustainedMs) || 0

    if (!alreadyInterrupted) {
      // interrupt
      this.emitter.emit('circuit-breaker', {
        sessionId,
        dimension,
        action: 'interrupt',
        metrics,
        sustainedMs,
      })

      this.callbacks.onLog?.(
        `[ResourceMonitor] ${dimension} daemon pressure interrupt: session=${sessionId} metrics=${JSON.stringify(metrics)}`,
      )

      try {
        await this.registry.interrupt(sessionId)
      } catch {
        // best-effort
      }

      this.daemonGrace = {
        interruptedAt: now,
        interruptedDimension: dimension,
        victimSessionId: sessionId,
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
      `[ResourceMonitor] ${dimension} daemon pressure kill: session=${sessionId} metrics=${JSON.stringify(metrics)}`,
    )

    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      // best-effort
    }

    // 写审计评论
    const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
    const entry = this.registry.get(sessionId)
    if (entry && this.callbacks.onAudit) {
      const auditInfo: AuditInfo = {
        sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
        runtimeType,
        dimension,
        metrics,
        sustainedMs,
        action: 'kill',
        killSuccess,
      }
      try {
        await this.callbacks.onAudit(auditInfo)
      } catch {
        // best-effort
      }
    }

    // close session
    try {
      await this.registry.close(sessionId)
    } catch {
      // best-effort
    }

    this.sessionStates.delete(sessionId)
  }

  // ─── per-session CPU/pids 监控 ────────────────────────────────

  /** per-session 采样 + 检查（CPU top consumer 模式） */
  private async checkPerSession(scopes: RuntimeResourceScope[], now: number): Promise<void> {
    // 收集所有 session 的采样数据
    const candidates: Array<{
      scope: RuntimeResourceScope
      state: SessionMonitorState
      cpuPercent: number
      throttling: boolean
      pidsRatio: number
    }> = []

    for (const scope of scopes) {
      try {
        const result = await this.sampleSession(scope, now)
        if (result) candidates.push(result)
      } catch (err) {
        this.callbacks.onLog?.(`[ResourceMonitor] error sampling ${scope.sessionId}: ${err}`)
      }
    }

    // pids 检查（优先级最高，立即处置）
    for (const c of candidates) {
      if (c.pidsRatio >= this.config.pidsThresholdRatio) {
        if (!c.state.saturatedSince.pids) c.state.saturatedSince.pids = now
        const sustainedMs = now - c.state.saturatedSince.pids
        if (sustainedMs >= this.config.cpuSustainedWindowMs) {
          await this.executeSessionCircuitBreaker(
            c.scope,
            c.state,
            'pids',
            {
              pidsCurrent: (await c.scope.stats()).pidsCurrent,
              pidsMax: this.config.pidsMax,
            },
            sustainedMs,
            now,
            c.state.wasInterrupted,
          )
        }
      } else {
        c.state.saturatedSince.pids = null
        // 注意：不在这里重置 wasInterrupted，因为它可能被 CPU 维度使用
      }
    }

    // CPU 检查：选 top consumer
    const quotaPercent = this.config.cpuMaxQuotaCores * 100
    const cpuCandidates = candidates.filter((c) => {
      return c.cpuPercent >= quotaPercent * this.config.cpuSaturationRatio && c.throttling
    })

    // 标记持续满载
    for (const c of cpuCandidates) {
      if (!c.state.saturatedSince.cpu) c.state.saturatedSince.cpu = now
    }
    // 未满载的重置
    for (const c of candidates) {
      if (!cpuCandidates.includes(c)) {
        c.state.saturatedSince.cpu = null
      }
    }

    // 检查持续窗口 + 输出停滞
    const sustainedCandidates = cpuCandidates.filter((c) => {
      const sustainedMs = now - (c.state.saturatedSince.cpu ?? now)
      if (sustainedMs < this.config.cpuSustainedWindowMs) return false

      // 检查输出是否停滞：buffer.lastAppendAt 超过阈值 → turn 无新输出
      const entry = this.registry.get(c.scope.sessionId)
      if (entry?.buffer) {
        const lastAppend = entry.buffer.lastAppendAt
        if (lastAppend > 0 && now - lastAppend < this.config.cpuOutputStallMs) {
          return false
        }
      }
      // buffer 无记录或已停滞 → 允许熔断
      return true
    })

    if (sustainedCandidates.length > 0) {
      // 选 top consumer（CPU delta 最大）
      sustainedCandidates.sort((a, b) => b.cpuPercent - a.cpuPercent)
      const top = sustainedCandidates[0]
      const sustainedMs = now - (top.state.saturatedSince.cpu ?? now)
      const wasInterrupted = top.state.wasInterrupted

      // DEBUG: 临时日志
      console.log()

      await this.executeSessionCircuitBreaker(
        top.scope,
        top.state,
        'cpu',
        { cpuPercent: top.cpuPercent, throttled: top.throttling ? 1 : 0 },
        sustainedMs,
        now,
        wasInterrupted,
      )
    }

    // 未满载的 session 重置 wasInterrupted
    for (const c of candidates) {
      if (!cpuCandidates.includes(c)) {
        c.state.wasInterrupted = false
      }
    }
  }

  /** 采样单个 session，返回采样结果 */
  private async sampleSession(
    scope: RuntimeResourceScope,
    now: number,
  ): Promise<{
    scope: RuntimeResourceScope
    state: SessionMonitorState
    cpuPercent: number
    throttling: boolean
    pidsRatio: number
  } | null> {
    const sessionId = scope.sessionId
    let state = this.sessionStates.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        lastSample: null,
        saturatedSince: { cpu: null, memory: null, io: null, pids: null },
        interruptedAt: null,
        interruptedDimension: null,
        wasInterrupted: false,
      }
      this.sessionStates.set(sessionId, state)
    }

    // 跳过正在 grace period 中的 session
    if (state.interruptedAt) {
      const elapsed = now - state.interruptedAt
      if (elapsed < this.config.graceMs) {
        const stats = await scope.stats()
        state.lastSample = { timestamp: now, stats }
        return null
      }
      // grace 结束，清除 interruptedAt（wasInterrupted 已在 interrupt 时设置）
      state.interruptedAt = null
      state.interruptedDimension = null
      const stats = await scope.stats()
      state.lastSample = { timestamp: now, stats }
      return null
    }

    const stats = await scope.stats()
    const currentSample: SamplePoint = { timestamp: now, stats }

    if (!state.lastSample) {
      state.lastSample = currentSample
      return null
    }

    const cpuPercent = computeCpuPercent(state.lastSample, currentSample)
    const throttling = isThrottlingGrowing(state.lastSample, currentSample)
    const pidsRatio = stats.pidsCurrent / this.config.pidsMax

    const result = { scope, state, cpuPercent, throttling, pidsRatio }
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

      try {
        await this.registry.interrupt(sessionId)
      } catch {
        // best-effort
      }

      state.interruptedAt = now
      state.interruptedDimension = dimension
      state.wasInterrupted = true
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

    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      // best-effort
    }

    // 写审计评论
    const runtimeType = this.callbacks.getRuntimeType?.(sessionId) ?? 'unknown'
    const entry = this.registry.get(sessionId)
    if (entry && this.callbacks.onAudit) {
      const auditInfo: AuditInfo = {
        sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
        runtimeType,
        dimension,
        metrics,
        sustainedMs,
        action: 'kill',
        killSuccess,
      }
      try {
        await this.callbacks.onAudit(auditInfo)
      } catch {
        // best-effort
      }
    }

    // close session
    try {
      await this.registry.close(sessionId)
    } catch {
      // best-effort
    }

    this.sessionStates.delete(sessionId)
  }
}

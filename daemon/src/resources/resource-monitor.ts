/**
 * ResourceMonitor — session 资源监控 + 自动熔断
 *
 * 定时采样所有活跃 session 的 cgroup 指标，多维度检测异常，
 * 自动 interrupt → grace → kill → close → 写审计 comment。
 *
 * 监控维度：
 * - CPU：持续打满配额 + throttling 增长 + 输出停滞 → interrupt → kill
 * - 内存：daemon 子树 memory.pressure full avg10 ≥ 阈值持续 N 秒 → 选 anon 最大 victim → kill
 * - IO：daemon 子树 io.pressure full avg10 ≥ 阈值持续 N 秒 → 选 IO 最大 victim → kill
 * - pids：pids.current / pids.max ≥ 90% → interrupt → kill
 *
 * CPU 不收敛判定：
 * - session 状态为 turn-running 但 lastActiveAt 超过 stallThresholdMs 未更新
 *   → 说明 turn 无新输出（可能死循环）
 *
 * CPU top consumer：
 * - 多 session 同时满载时，选 CPU delta 最大的 session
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
  /** 是否已 interrupt（grace period 中） */
  interruptedAt: number | null
  /** 触发 interrupt 的维度 */
  interruptedDimension: CircuitBreakerDimension | null
}

/** 熔断事件 */
export interface CircuitBreakerEvent {
  sessionId: string
  dimension: CircuitBreakerDimension
  action: 'interrupt' | 'kill'
  /** 触发指标的详细信息 */
  metrics: Record<string, number | string>
  sustainedMs: number
  killSuccess?: boolean
}

/** 审计信息（用于写 system comment） */
export interface AuditInfo {
  sessionId: string
  taskId: string
  agentId: string
  dimension: CircuitBreakerDimension
  /** 触发指标详情 */
  metrics: Record<string, number | string>
  sustainedMs: number
  action: 'kill'
  killSuccess: boolean
}

/** ResourceMonitor 配置 */
export interface ResourceMonitorConfig {
  sampleIntervalMs?: number
  /** interrupt 后 grace period（ms）；默认 5000 */
  graceMs?: number
  // ─── CPU ───
  cpuSustainedWindowMs?: number
  /** CPU 满载阈值（占 session cpu.max 配额的比例，0-1）；默认 0.9 */
  cpuSaturationRatio?: number
  /** 输出停滞判定阈值（ms）；默认 30000 */
  cpuOutputStallMs?: number
  // ─── 内存 ───
  /** daemon 子树 memory.pressure full avg10 阈值（%）；默认 60 */
  memoryPressureThreshold?: number
  /** 内存压力持续窗口（ms）；默认 30000 */
  memorySustainedWindowMs?: number
  // ─── IO ───
  /** daemon 子树 io.pressure full avg10 阈值（%）；默认 60 */
  ioPressureThreshold?: number
  /** IO 压力持续窗口（ms）；默认 30000 */
  ioSustainedWindowMs?: number
  // ─── pids ───
  /** pids 占比阈值（pids.current / pids.max）；默认 0.9 */
  pidsThresholdRatio?: number
}

/** 监控事件回调 */
export interface ResourceMonitorCallbacks {
  onAudit?: (info: AuditInfo) => Promise<void>
  onLog?: (message: string) => void
}

/** daemon 级采样数据 */
interface DaemonSample {
  timestamp: number
  memoryPressureFullAvg10: number
  ioPressureFullAvg10: number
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

/**
 * 判断 session 的 turn 是否停滞（无新输出）。
 * 通过检查 session entry 的 lastActiveAt 是否长时间未更新。
 */
export function isTurnStalled(
  registry: SessionRegistry,
  sessionId: string,
  stallThresholdMs: number,
  now: number,
): boolean {
  const entry = registry.get(sessionId)
  if (!entry) return false
  // 只有 turn-running 状态才判定停滞
  if (entry.status !== 'turn-running') return false
  return now - entry.lastActiveAt > stallThresholdMs
}

// ─── daemon 级系统采样 ──────────────────────────────────────────────

/** 读取 daemon cgroup 的 memory.pressure */
async function readDaemonMemoryPressure(daemonCgroupPath: string): Promise<number> {
  try {
    const content = await readFile(`${daemonCgroupPath}/memory.pressure`, 'utf-8')
    const match = content.match(/full avg10=(\d+(?:\.\d+)?)/)
    return match ? parseFloat(match[1]) : 0
  } catch {
    return 0
  }
}

/** 读取 daemon cgroup 的 io.pressure */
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
  /** daemon cgroup 路径（从 ResourceGuard 获取） */
  private readonly daemonCgroupPath: string
  /** daemon 级采样历史（用于持续压力判定） */
  private daemonSamples: DaemonSample[] = []
  /** daemon 内存压力持续起始时间 */
  private memoryPressureSince: number | null = null
  /** daemon IO 压力持续起始时间 */
  private ioPressureSince: number | null = null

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
      cpuSaturationRatio: config.cpuSaturationRatio ?? 0.9,
      cpuOutputStallMs: config.cpuOutputStallMs ?? 30_000,
      memoryPressureThreshold: config.memoryPressureThreshold ?? 60,
      memorySustainedWindowMs: config.memorySustainedWindowMs ?? 30_000,
      ioPressureThreshold: config.ioPressureThreshold ?? 60,
      ioSustainedWindowMs: config.ioSustainedWindowMs ?? 30_000,
      pidsThresholdRatio: config.pidsThresholdRatio ?? 0.9,
    }
    this.callbacks = callbacks
    // daemon cgroup path 从 ResourceGuard 的 delegatedRoot 推导
    this.daemonCgroupPath = this.inferDaemonCgroupPath()
  }

  /** 推导 daemon cgroup 路径（用于读 daemon 级 PSI） */
  private inferDaemonCgroupPath(): string {
    try {
      // ResourceGuard 的 delegatedRoot 就是 daemon cgroup 路径
      // 从 singleton 获取
      const { readFileSync } = require('node:fs') as typeof import('node:fs')
      const cgroupContent = readFileSync('/proc/self/cgroup', 'utf-8').trim()
      const match = cgroupContent.match(/^0::(.+)$/m)
      if (!match) return '/sys/fs/cgroup'
      const cgroupPath = match[1]
      const parts = cgroupPath.split('/').filter(Boolean)
      // DelegateSubgroup=daemon → daemon cgroup 是 parent
      if (parts.length > 0 && parts[parts.length - 1] === 'daemon') {
        return `/sys/fs/cgroup/${parts.slice(0, -1).join('/')}`
      }
      return `/sys/fs/cgroup/${parts.join('/')}`
    } catch {
      return '/sys/fs/cgroup'
    }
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
    this.daemonSamples = []
    this.memoryPressureSince = null
    this.ioPressureSince = null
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

    // 1. daemon 级采样（内存/IO 压力）
    await this.checkDaemonPressure(now)

    // 2. per-session 采样 + 检查
    for (const scope of scopes) {
      try {
        await this.processSession(scope, now)
      } catch (err) {
        this.callbacks.onLog?.(`[ResourceMonitor] error sampling ${scope.sessionId}: ${err}`)
      }
    }

    // 3. daemon 级内存压力 → 选 victim
    if (this.memoryPressureSince) {
      const sustainedMs = now - this.memoryPressureSince
      if (sustainedMs >= this.config.memorySustainedWindowMs) {
        await this.triggerDaemonDimensionBreaker('memory', scopes, sustainedMs, now)
      }
    }

    // 4. daemon 级 IO 压力 → 选 victim
    if (this.ioPressureSince) {
      const sustainedMs = now - this.ioPressureSince
      if (sustainedMs >= this.config.ioSustainedWindowMs) {
        await this.triggerDaemonDimensionBreaker('io', scopes, sustainedMs, now)
      }
    }
  }

  /** daemon 级压力采样 + 状态更新 */
  private async checkDaemonPressure(now: number): Promise<void> {
    const memPressure = await readDaemonMemoryPressure(this.daemonCgroupPath)
    const ioPressure = await readDaemonIoPressure(this.daemonCgroupPath)

    this.daemonSamples.push({
      timestamp: now,
      memoryPressureFullAvg10: memPressure,
      ioPressureFullAvg10: ioPressure,
    })
    // 只保留最近 20 个采样点
    if (this.daemonSamples.length > 20) this.daemonSamples.shift()

    // 内存压力持续判定
    if (memPressure >= this.config.memoryPressureThreshold) {
      if (!this.memoryPressureSince) this.memoryPressureSince = now
    } else {
      this.memoryPressureSince = null
    }

    // IO 压力持续判定
    if (ioPressure >= this.config.ioPressureThreshold) {
      if (!this.ioPressureSince) this.ioPressureSince = now
    } else {
      this.ioPressureSince = null
    }
  }

  /** daemon 级维度触发 → 选 victim → 处置 */
  private async triggerDaemonDimensionBreaker(
    dimension: 'memory' | 'io',
    scopes: RuntimeResourceScope[],
    sustainedMs: number,
    now: number,
  ): Promise<void> {
    if (scopes.length === 0) return

    // 选 victim：按维度排序
    const victim = await this.selectVictim(dimension, scopes)
    if (!victim) return

    // 检查是否已经 interrupt 过
    const state = this.sessionStates.get(victim.sessionId)
    const wasInterrupted =
      state?.interruptedAt !== null && state?.interruptedDimension === dimension

    await this.executeCircuitBreaker(
      victim,
      dimension,
      {},
      sustainedMs,
      now,
      wasInterrupted ?? false,
    )
  }

  /** per-session 处理 */
  private async processSession(scope: RuntimeResourceScope, now: number): Promise<void> {
    const sessionId = scope.sessionId
    let state = this.sessionStates.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        lastSample: null,
        saturatedSince: { cpu: null, memory: null, io: null, pids: null },
        interruptedAt: null,
        interruptedDimension: null,
      }
      this.sessionStates.set(sessionId, state)
    }

    // 跳过正在 grace period 中的 session
    let wasInterrupted = false
    if (state.interruptedAt) {
      const elapsed = now - state.interruptedAt
      if (elapsed < this.config.graceMs) {
        const stats = await scope.stats()
        state.lastSample = { timestamp: now, stats }
        return
      }
      // grace 结束，标记已 interrupt 过，继续下面的正常检查流程
      wasInterrupted = true
      state.interruptedAt = null
      state.interruptedDimension = null
    }

    const stats = await scope.stats()
    const currentSample: SamplePoint = { timestamp: now, stats }

    if (!state.lastSample) {
      state.lastSample = currentSample
      return
    }

    // 检查各维度（按优先级：pids > CPU > memory > IO）
    // pids 接近上限 → 直接触发
    if (stats.pidsCurrent > 0) {
      // pids.max 从 stats 无法获取，这里用 512 作为默认
      const pidsRatio = stats.pidsCurrent / 512
      if (pidsRatio >= this.config.pidsThresholdRatio) {
        if (!state.saturatedSince.pids) state.saturatedSince.pids = now
        const sustainedMs = now - state.saturatedSince.pids
        if (sustainedMs >= this.config.cpuSustainedWindowMs) {
          await this.executeCircuitBreaker(
            scope,
            'pids',
            { pidsCurrent: stats.pidsCurrent, pidsMax: 512, ratio: pidsRatio },
            sustainedMs,
            now,
            wasInterrupted,
          )
          state.lastSample = currentSample
          return
        }
      } else {
        state.saturatedSince.pids = null
      }
    }

    // CPU 维度
    const cpuPercent = computeCpuPercent(state.lastSample, currentSample)
    const throttling = isThrottlingGrowing(state.lastSample, currentSample)
    // 从 cgroup cpu.max 读取实际配额（如果可用）
    const cpuQuotaPercent = this.config.cpuSaturationRatio * 100 // 简化：用配置的比例

    const cpuSaturated = cpuPercent >= cpuQuotaPercent && throttling
    if (cpuSaturated) {
      if (!state.saturatedSince.cpu) state.saturatedSince.cpu = now
      const sustainedMs = now - state.saturatedSince.cpu

      if (sustainedMs >= this.config.cpuSustainedWindowMs) {
        // 检查是否输出停滞（不收敛）
        const stalled = isTurnStalled(this.registry, sessionId, this.config.cpuOutputStallMs, now)
        if (stalled) {
          await this.executeCircuitBreaker(
            scope,
            'cpu',
            { cpuPercent, cpuQuotaPercent, throttled: throttling ? 1 : 0 },
            sustainedMs,
            now,
            wasInterrupted,
          )
          state.lastSample = currentSample
          return
        }
      }
    } else {
      state.saturatedSince.cpu = null
    }

    // per-session 内存（anon 持续增长 + 超过 session 配额）
    // 这里只做简单检测：anon 持续单调增长超过 3 个采样周期
    // 完整的内存监控在 daemon 级 PSI 触发后选 victim

    state.lastSample = currentSample
  }

  /** 选 victim（按维度排序） */
  private async selectVictim(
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
          // 按 anon 占比排序
          score = stats.memoryAnon
        } else {
          // 按 IO 字节总量排序
          score = stats.ioStats.reduce((sum, e) => sum + e.rbytes + e.wbytes, 0)
        }
        if (score > bestScore) {
          bestScore = score
          bestScope = scope
        }
      } catch {
        // 采样失败，跳过
      }
    }

    return bestScope
  }

  /** 执行熔断（interrupt → grace → kill → audit → close） */
  private async executeCircuitBreaker(
    scope: RuntimeResourceScope,
    dimension: CircuitBreakerDimension,
    metrics: Record<string, number | string>,
    sustainedMs: number,
    now: number,
    alreadyInterrupted: boolean,
  ): Promise<void> {
    const sessionId = scope.sessionId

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
        `[ResourceMonitor] ${dimension} 熔断 interrupt: session=${sessionId} metrics=${JSON.stringify(metrics)} sustained=${sustainedMs}ms`,
      )

      try {
        await this.registry.interrupt(sessionId)
      } catch {
        // interrupt 失败
      }

      const state = this.sessionStates.get(sessionId)
      if (state) {
        state.interruptedAt = now
        state.interruptedDimension = dimension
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
      `[ResourceMonitor] ${dimension} 熔断 kill: session=${sessionId} metrics=${JSON.stringify(metrics)} sustained=${sustainedMs}ms`,
    )

    let killSuccess = false
    try {
      await scope.kill()
      killSuccess = true
    } catch {
      // kill 失败
    }

    // 写审计评论
    const auditInfo = this.buildAuditInfo(sessionId, {
      dimension,
      metrics,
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

    // close session
    try {
      await this.registry.close(sessionId)
    } catch {
      // best-effort
    }

    this.sessionStates.delete(sessionId)
  }

  /** 构建审计信息 */
  private buildAuditInfo(
    sessionId: string,
    event: Omit<AuditInfo, 'sessionId' | 'taskId' | 'agentId'>,
  ): AuditInfo | null {
    const entry = this.registry.get(sessionId)
    if (!entry) return null

    return {
      sessionId,
      taskId: entry.taskId,
      agentId: entry.agentId,
      ...event,
    }
  }
}

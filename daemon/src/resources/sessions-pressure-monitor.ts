/**
 * SessionsPressureMonitor — sessions 子树聚合内存/IO 压力监控
 *
 * 采样 sessions cgroup 子树的 memory.pressure / io.pressure，两条信号各自独立计时，
 * 持续满窗后选出可归因 victim，产出 interrupt/kill proposal（collector 模式）或直接执行（直连模式）。
 *
 * 状态只在本类内部：压力窗口起点、PSI 健康、末次成功读数、直接关闭中的 session。
 * 与 SessionLimitsMonitor（单 session 配额/上限）互不共享状态；事件、proposal 收集与 kill 处置
 * 由壳 ResourceMonitor 通过 MonitorHost 提供。
 */

import type { SessionRegistry } from '../session/registry'
import type { ActionProposal } from './coordinator'
import type { RuntimeResourceScope } from './interface'
import type { ResourceGuard } from './resource-guard'
import { readSessionsIoPressure, readSessionsMemoryPressure } from './resource-metrics'
import type {
  IoPsiReadResult,
  MonitorHost,
  PsiDimension,
  PsiHealth,
  PsiReadResult,
  ResourceMonitorCallbacks,
  ResourceMonitorConfig,
} from './resource-monitor-types'

export interface SessionsPressureMonitorDeps {
  resourceGuard: ResourceGuard
  registry: SessionRegistry
  config: Required<ResourceMonitorConfig>
  callbacks: ResourceMonitorCallbacks
  host: MonitorHost
}

export class SessionsPressureMonitor {
  private readonly registry: SessionRegistry
  private readonly config: Required<ResourceMonitorConfig>
  private readonly callbacks: ResourceMonitorCallbacks
  private readonly host: MonitorHost
  private readonly pressureCgroupPath: string
  /** Direct-mode shutdowns own their 300ms grace instead of waiting for a later sample tick. */
  private readonly directShutdownSessionIds = new Set<number>()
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

  constructor(deps: SessionsPressureMonitorDeps) {
    this.registry = deps.registry
    this.config = deps.config
    this.callbacks = deps.callbacks
    this.host = deps.host
    this.pressureCgroupPath = deps.resourceGuard.sessionsCgroupPath
  }

  /** 一轮 sessions 聚合压力检查：先采样压力，再按持续窗口执行熔断 */
  async check(now: number, scopes: RuntimeResourceScope[]): Promise<void> {
    await this.checkDaemonPressure(now)
    await this.checkDaemonGrace(scopes, now)
  }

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
    this.host.emit({
      sessionId,
      dimension,
      action: 'interrupt',
      metrics,
      sustainedMs,
    })
    this.host.emit({
      sessionId,
      dimension,
      action: 'kill',
      metrics,
      sustainedMs,
    })
    this.callbacks.onLog?.(
      `[ResourceMonitor] ${dimension} sessions pressure kill: session=${sessionId}`,
    )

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
          this.resetPressureWindow(dimension)
          await this.host.kill(sessionId, dimension, metrics, sustainedMs)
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
      void this.host.kill(sessionId, dimension, metrics, sustainedMs).finally(() => {
        this.directShutdownSessionIds.delete(sessionId)
      })
    }, 300).unref?.()
  }
}

/**
 * StallDetector — turn 进度停滞检测器
 *
 * 独立于 ResourceMonitor（CPU Breaker），检测"turn 长时间无可观测进展"的场景：
 * - quiet-hot：长时间无 RuntimeOutput + CPU 持续 >= 0.8 core 単线程 CPU 卡死
 * - spam-hot：高频 RuntimeOutput + CPU 热 刷屏死循环
 *
 * 只产出 ActionProposal[]，不直接操作 session。
 */

import type { SessionRegistry } from '../session/registry'
import { buildCircuitBreakerNotice } from './circuit-breaker-notice'
import type { ActionProposal } from './coordinator'
import type { ResourceGuard } from './resource-guard'

// ─── 类型 ───────────────────────────────────────────────────────��──

export type StallType = 'quiet-hot' | 'spam-hot'

export interface StallDetectorConfig {
  /** 采样间隔 (ms)，默认 30_000 */
  sampleIntervalMs?: number
  /** turn 最小运行时长后才开始检测 (ms)，默认 600_000 (10min) */
  minTurnAgeMs?: number
  /** CPU 判定为 "hot" 的阈值 (单核百分比)，默认 80 (0.8 core) */
  cpuHotPercent?: number
  // ─── spam-hot ───
  /** 高频输出判定阈值 (events/s)，默认 100 */
  spamRateThreshold?: number
  /** spam-hot 所需最短 duration (ms)，默认 180_000 (3min) */
  spamHotWindowMs?: number
  /** spam-hot 最大 strike 数，默认 2（仅在 spamHotAutoKillEnabled=true 时用于决定 kill） */
  spamHotMaxStrikes?: number
  /** spam-hot 是否启用自动 kill，默认 false（v1 只 interrupt + record） */
  spamHotAutoKillEnabled?: boolean

  // ─── quiet-hot ───
  /** quiet-hot 需无输出时长 (ms)，默认 600_000 (10min) */
  quietHotOutputStallMs?: number
  /** quiet-hot 最大 strike 数，默认 3 */
  quietHotMaxStrikes?: number

  /** interrupt grace 时长 (ms)，默认 30_000 */
  graceMs?: number
}

interface SessionStallState {
  sessionId: number

  lastSample: {
    timestamp: number
    cpuUsageUsec: number
    runtimeOutputCount: number
  } | null

  activeType: StallType | null
  activeSince: number | null

  strikesByType: Record<StallType, number>
  interruptedAtByType: Record<StallType, number | null>
}

// ─── StallDetector ─────────────────────────────────────────────────

export class StallDetector {
  private readonly registry: SessionRegistry
  private readonly resourceGuard: ResourceGuard | null
  private readonly config: Required<StallDetectorConfig>
  private readonly sessionStates = new Map<number, SessionStallState>()
  private timer: ReturnType<typeof setInterval> | null = null
  private log: (msg: string) => void
  private onKillAudit?: (sessionId: number, metrics: Record<string, number | string>) => void
  /** interrupt 已执行时投递预警（Task 43445）；best-effort。 */
  private onInterrupt?: (info: { sessionId: number; notice: string }) => void
  /** kill 的关闭尝试结束后通知 Daemon 本地恢复；task/agent 来自关闭前捕获的 entry。 */
  private onKilled?: (info: { sessionId: number; taskId: number; agentId: number }) => void

  constructor(
    registry: SessionRegistry,
    resourceGuard: ResourceGuard | null = null,
    config: StallDetectorConfig = {},
    log: (msg: string) => void = console.log,
  ) {
    this.registry = registry
    this.resourceGuard = resourceGuard
    this.config = {
      sampleIntervalMs: config.sampleIntervalMs ?? 30_000,
      minTurnAgeMs: config.minTurnAgeMs ?? 600_000,
      cpuHotPercent: config.cpuHotPercent ?? 80,
      spamRateThreshold: config.spamRateThreshold ?? 100,
      spamHotWindowMs: config.spamHotWindowMs ?? 180_000,
      spamHotMaxStrikes: config.spamHotMaxStrikes ?? 2,
      spamHotAutoKillEnabled: config.spamHotAutoKillEnabled ?? false,
      quietHotOutputStallMs: config.quietHotOutputStallMs ?? 600_000,
      quietHotMaxStrikes: config.quietHotMaxStrikes ?? 3,
      graceMs: config.graceMs ?? 30_000,
    }
    this.log = log
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.sampleAndEvaluate()
    }, this.config.sampleIntervalMs)
    this.log(`[StallDetector] started, interval=${this.config.sampleIntervalMs}ms`)
  }

  /** 设置 kill 审计回调 */
  setOnKillAudit(
    cb: (sessionId: number, metrics: Record<string, number | string>) => Promise<void>,
  ): void {
    this.onKillAudit = cb
  }

  /** 设置 interrupt 预警回调（Task 43445）。 */
  setOnInterrupt(cb: (info: { sessionId: number; notice: string }) => void): void {
    this.onInterrupt = cb
  }

  /** 设置关闭尝试结束后的本地恢复回调。 */
  setOnKilled(cb: (info: { sessionId: number; taskId: number; agentId: number }) => void): void {
    this.onKilled = cb
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.sessionStates.clear()
    this.log('[StallDetector] stopped')
  }

  async evaluate(): Promise<ActionProposal[]> {
    return this.sampleAndEvaluate()
  }

  getState(sessionId: number): SessionStallState | undefined {
    return this.sessionStates.get(sessionId)
  }

  // ─── 核心逻辑 ──────────────────────────────────────────────────

  private async sampleAndEvaluate(): Promise<ActionProposal[]> {
    const proposals: ActionProposal[] = []
    const now = Date.now()

    const turnRunningEntries = this.registry.listTurnRunningEntries()

    for (const entry of turnRunningEntries) {
      // 排除「仅后台命令撑起的运行中」：它不是 turn 进度停滞，避免 CPU 密的后台命令被
      // quiet-hot 误判 kill；真实 turn 与活跃子代理仍进入检测（子代理卡死靠这里救援）。
      if (!entry.turnActive && !entry.subagentActive) {
        this.sessionStates.delete(entry.sessionId)
        continue
      }
      const sessionId = entry.sessionId
      const turnAge = entry.lastTurnAt ? now - entry.lastTurnAt : -1

      if (turnAge < 0 || turnAge < this.config.minTurnAgeMs) {
        this.sessionStates.delete(sessionId)
        continue
      }

      let state = this.sessionStates.get(sessionId)
      if (!state) {
        state = {
          sessionId,
          lastSample: null,
          activeType: null,
          activeSince: null,
          strikesByType: { 'quiet-hot': 0, 'spam-hot': 0 },
          interruptedAtByType: { 'quiet-hot': null, 'spam-hot': null },
        }
        this.sessionStates.set(sessionId, state)
      }

      const outputAge = now - Math.max(entry.lastRuntimeOutputAt, entry.lastTurnAt ?? 0)

      let cpuPercent = 0
      let appendRate = 0

      // 读取 session cgroup stats（如果 ResourceGuard 可用）
      try {
        const stats = await this.getSessionStats(sessionId)
        if (stats && state.lastSample) {
          const dtSec = (now - state.lastSample.timestamp) / 1000
          if (dtSec > 0) {
            const cpuDelta = stats.cpuUsageUsec - state.lastSample.cpuUsageUsec
            cpuPercent = (cpuDelta / (dtSec * 1_000_000)) * 100

            const outputDelta = entry.runtimeOutputCount - state.lastSample.runtimeOutputCount
            appendRate = outputDelta / dtSec
          }
        }

        if (stats) {
          state.lastSample = {
            timestamp: now,
            cpuUsageUsec: stats.cpuUsageUsec,
            runtimeOutputCount: entry.runtimeOutputCount,
          }
        }
      } catch {
        // best-effort
      }

      if (!state.lastSample) {
        state.lastSample = {
          timestamp: now,
          cpuUsageUsec: 0,
          runtimeOutputCount: entry.runtimeOutputCount,
        }
        continue
      }

      // ─── 分类 ─────────────────────────────────────────────────

      let candidate: StallType | null = null

      // spam-hot：独立分支，不要求 output stalled
      if (appendRate >= this.config.spamRateThreshold && cpuPercent >= this.config.cpuHotPercent) {
        if (turnAge >= this.config.spamHotWindowMs) {
          candidate = 'spam-hot'
        }
      } else if (outputAge >= this.config.quietHotOutputStallMs) {
        if (cpuPercent >= this.config.cpuHotPercent) {
          candidate = 'quiet-hot'
        }
      }

      // ─── 状态更新 ─────────────────────────────────────────────

      if (candidate && !this.isInGrace(state, candidate, now)) {
        if (state.activeType !== candidate) {
          state.activeType = candidate
          state.activeSince = now
        }

        const activeDuration = now - (state.activeSince ?? now)
        const shouldTrigger = this.shouldTrigger(candidate, activeDuration)

        if (shouldTrigger) {
          proposals.push(this.makeProposal(state, candidate, now))
        }
      } else if (!candidate) {
        // 恢复：有输出 清除状态和 strike
        this.clearStrikes(state)
      }

      if (!candidate && state.activeType) {
        state.activeType = null
        state.activeSince = null
      }
    }

    return proposals
  }

  // ─── 辅助 ──────────────────────────────────────────────────────

  private isInGrace(state: SessionStallState, type: StallType, now: number): boolean {
    const interruptedAt = state.interruptedAtByType[type]
    return interruptedAt !== null && now - interruptedAt < this.config.graceMs
  }

  private shouldTrigger(type: StallType, activeDuration: number): boolean {
    switch (type) {
      case 'spam-hot':
        return activeDuration >= this.config.spamHotWindowMs
      case 'quiet-hot':
        // outputAge already checked >= quietHotOutputStallMs, trigger immediately
        return true
    }
  }

  private clearStrikes(state: SessionStallState): void {
    state.strikesByType = { 'quiet-hot': 0, 'spam-hot': 0 }
    state.activeType = null
    state.activeSince = null
  }

  /** 生成 proposal。 */
  private makeProposal(state: SessionStallState, type: StallType, now: number): ActionProposal {
    // 计算将以 onAccepted 同步推行的 strikes（当前值 + 1）
    const currentStrikes = state.strikesByType[type]
    const nextStrikes = currentStrikes + 1

    const maxStrikes =
      type === 'quiet-hot' ? this.config.quietHotMaxStrikes : this.config.spamHotMaxStrikes

    // Confirmed quiet stalls close the running session immediately. spam-hot retains
    // its existing configurable interrupt/strike behavior because it is a separate
    // resource-abuse protection, not a no-progress diagnosis.
    const action: 'interrupt' | 'kill' =
      type !== 'spam-hot'
        ? 'kill'
        : !this.config.spamHotAutoKillEnabled
          ? 'interrupt'
          : nextStrikes >= maxStrikes
            ? 'kill'
            : 'interrupt'

    const isKill = action === 'kill'
    const sustainedMs = now - (state.activeSince ?? now)
    const notice = buildCircuitBreakerNotice({
      dimension: 'progress',
      metrics: { stallType: type, strikes: nextStrikes, turnAgeMs: sustainedMs },
      sustainedMs,
      action,
      stallType: type,
    })

    return {
      sessionId: state.sessionId,
      source: 'stall-detector',
      dimension: 'progress',
      action,
      priority: 0, // Coordinator assigns actual priority via getPriority()
      metrics: {
        stallType: type,
        strikes: nextStrikes,
        turnAgeMs: sustainedMs,
      },
      onAccepted: async () => {
        // 只在被 Coordinator accept 后才推进 strike/cooldown
        state.strikesByType[type] = nextStrikes
        state.interruptedAtByType[type] = now
        // kill 执行真实 kill 流程；interrupt 只投预警，不落终态（Task 43445）
        if (isKill) {
          await this.executeKill(state.sessionId, type, notice)
        } else {
          this.onInterrupt?.({ sessionId: state.sessionId, notice })
        }
      },
    }
  }

  /** 通过 ResourceGuard 读取 session cgroup stats */
  private async getSessionStats(sessionId: number): Promise<{ cpuUsageUsec: number } | null> {
    if (!this.resourceGuard) return null
    const scope = this.resourceGuard.getScope(sessionId)
    if (!scope) return null
    try {
      const stats = await scope.stats()
      return { cpuUsageUsec: stats.cpuUsageUsec }
    } catch {
      return null
    }
  }

  /** 执行真实的 kill 流程：registry.close 负责 scope drain 后的 hard-kill fallback。 */
  private async executeKill(sessionId: number, type: StallType, notice?: string): Promise<void> {
    const entry = this.registry.get(sessionId)
    const lastRuntimeOutputAt = entry?.lastRuntimeOutputAt ?? 0
    const outputAgeMs = lastRuntimeOutputAt > 0 ? Date.now() - lastRuntimeOutputAt : -1
    let cleanupOutcome: 'drained' | 'hard-kill-succeeded' | 'hard-kill-failed' | undefined
    try {
      cleanupOutcome = await this.registry.close(sessionId, {
        reason: 'stalled',
        closeCause: 'stalled',
        stallType: type,
        lastRuntimeOutputAt,
        outputAgeMs,
        ...(notice ? { notice } : {}),
      })
    } catch {
      cleanupOutcome = undefined
    }
    if (entry) {
      try {
        this.onKilled?.({
          sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
        })
      } catch {
        /* best-effort */
      }
    }
    this.sessionStates.delete(sessionId)
    this.log(`[StallDetector] killed session ${sessionId} (type=${type})`)
    // 写审计 comment
    if (this.onKillAudit) {
      try {
        await this.onKillAudit(sessionId, {
          stallType: type,
          cleanupOutcome: cleanupOutcome ?? 'unknown',
          killSuccess: cleanupOutcome === 'hard-kill-succeeded' ? 1 : 0,
          lastRuntimeOutputAt,
          outputAgeMs,
          source: 'stall-detector',
          ...(notice ? { notice } : {}),
        })
      } catch {
        /* best-effort */
      }
    }
  }
}

/**
 * StallDetector — turn 进度停滞检测器
 *
 * 独立于 ResourceMonitor（CPU Breaker），检测"turn 长时间无可观测进展"的场景：
 * - quiet-hot：长时间无 RuntimeOutput + CPU 持续 >= 0.8 core 単线程 CPU 卡死
 * - spam-hot：高频 RuntimeOutput + CPU 热 刷屏死循环
 * - quiet-idle：长时间无 RuntimeOutput + CPU/IO 都低 LLM hang / 等待锁 / 网络超时
 *
 * 只产出 ActionProposal[]，不直接操作 session。
 */

import type { SessionRegistry } from '../session/registry'
import type { ActionProposal } from './coordinator'
import type { ResourceGuard } from './resource-guard'

// ─── 类型 ───────────────────────────────────────────────────────��──

export type StallType = 'quiet-hot' | 'spam-hot' | 'quiet-idle'

export interface StallDetectorConfig {
  /** 采样间隔 (ms)，默认 30_000 */
  sampleIntervalMs?: number
  /** turn 最小运行时长后才开始检测 (ms)，默认 600_000 (10min) */
  minTurnAgeMs?: number
  /** CPU 判定为 "hot" 的阈值 (单核百分比)，默认 80 (0.8 core) */
  cpuHotPercent?: number
  /** I/O 判定为 "idle" 的阈值 (bytes/s)，默认 10_000 */
  ioIdleBytesPerSec?: number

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

  // ─── quiet-idle ───
  /** quiet-idle 需无输出时长 (ms)，默认 900_000 (15min) */
  quietIdleWindowMs?: number
  /** quiet-idle cooldown (ms)，默认 900_000 (15min) */
  quietIdleCooldownMs?: number

  /** interrupt grace 时长 (ms)，默认 30_000 */
  graceMs?: number
}

interface SessionStallState {
  sessionId: string

  lastSample: {
    timestamp: number
    cpuUsageUsec: number
    runtimeOutputCount: number
    ioBytes: number
  } | null

  activeType: StallType | null
  activeSince: number | null

  strikesByType: Record<StallType, number>
  interruptedAtByType: Record<StallType, number | null>
  cooldownUntilByType: Record<StallType, number | null>
}

// ─── StallDetector ─────────────────────────────────────────────────

export class StallDetector {
  private readonly registry: SessionRegistry
  private readonly resourceGuard: ResourceGuard | null
  private readonly config: Required<StallDetectorConfig>
  private readonly sessionStates = new Map<string, SessionStallState>()
  private timer: ReturnType<typeof setInterval> | null = null
  private log: (msg: string) => void
  private onKillAudit?: (sessionId: string, metrics: Record<string, number | string>) => void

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
      ioIdleBytesPerSec: config.ioIdleBytesPerSec ?? 10_000,
      spamRateThreshold: config.spamRateThreshold ?? 100,
      spamHotWindowMs: config.spamHotWindowMs ?? 180_000,
      spamHotMaxStrikes: config.spamHotMaxStrikes ?? 2,
      spamHotAutoKillEnabled: config.spamHotAutoKillEnabled ?? false,
      quietHotOutputStallMs: config.quietHotOutputStallMs ?? 600_000,
      quietHotMaxStrikes: config.quietHotMaxStrikes ?? 3,
      quietIdleWindowMs: config.quietIdleWindowMs ?? 900_000,
      quietIdleCooldownMs: config.quietIdleCooldownMs ?? 900_000,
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
    cb: (sessionId: string, metrics: Record<string, number | string>) => Promise<void>,
  ): void {
    this.onKillAudit = cb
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

  getState(sessionId: string): SessionStallState | undefined {
    return this.sessionStates.get(sessionId)
  }

  // ─── 核心逻辑 ──────────────────────────────────────────────────

  private async sampleAndEvaluate(): Promise<ActionProposal[]> {
    const proposals: ActionProposal[] = []
    const now = Date.now()

    const turnRunningEntries = this.registry.listTurnRunningEntries()

    for (const entry of turnRunningEntries) {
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
          strikesByType: { 'quiet-hot': 0, 'spam-hot': 0, 'quiet-idle': 0 },
          interruptedAtByType: { 'quiet-hot': null, 'spam-hot': null, 'quiet-idle': null },
          cooldownUntilByType: { 'quiet-hot': null, 'spam-hot': null, 'quiet-idle': null },
        }
        this.sessionStates.set(sessionId, state)
      }

      const outputAge = now - Math.max(entry.lastRuntimeOutputAt, entry.lastTurnAt ?? 0)

      let cpuPercent = 0
      let ioDelta = 0
      let appendRate = 0

      // 读取 session cgroup stats（如果 ResourceGuard 可用）
      try {
        const stats = await this.getSessionStats(sessionId)
        if (stats && state.lastSample) {
          const dtSec = (now - state.lastSample.timestamp) / 1000
          if (dtSec > 0) {
            const cpuDelta = stats.cpuUsageUsec - state.lastSample.cpuUsageUsec
            cpuPercent = (cpuDelta / (dtSec * 1_000_000)) * 100

            const ioBytes = stats.ioStats.reduce((s, e) => s + e.rbytes + e.wbytes, 0)
            ioDelta = (ioBytes - state.lastSample.ioBytes) / dtSec

            const outputDelta = entry.runtimeOutputCount - state.lastSample.runtimeOutputCount
            appendRate = outputDelta / dtSec
          }
        }

        if (stats) {
          const ioBytes = stats.ioStats.reduce((s, e) => s + e.rbytes + e.wbytes, 0)
          state.lastSample = {
            timestamp: now,
            cpuUsageUsec: stats.cpuUsageUsec,
            runtimeOutputCount: entry.runtimeOutputCount,
            ioBytes,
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
          ioBytes: 0,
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
        } else if (
          outputAge >= this.config.quietIdleWindowMs &&
          ioDelta < this.config.ioIdleBytesPerSec
        ) {
          candidate = 'quiet-idle'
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
          const proposal = this.makeProposal(state, candidate, now)
          if (proposal) {
            proposals.push(proposal)
          }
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
      case 'quiet-idle':
        // outputAge already checked >= quietIdleWindowMs, trigger immediately
        return true
    }
  }

  private clearStrikes(state: SessionStallState): void {
    state.strikesByType = { 'quiet-hot': 0, 'spam-hot': 0, 'quiet-idle': 0 }
    state.activeType = null
    state.activeSince = null
  }

  /** 生成 proposal，返回 null 表示跳过（如 quiet-idle 在 cooldown 中） */
  private makeProposal(
    state: SessionStallState,
    type: StallType,
    now: number,
  ): ActionProposal | null {
    // quiet-idle cooldown check：在 cooldown 期间不产生任何 proposal
    if (type === 'quiet-idle') {
      const cooldownUntil = state.cooldownUntilByType['quiet-idle']
      if (cooldownUntil && now < cooldownUntil) {
        return null
      }
    }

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

    return {
      sessionId: state.sessionId,
      source: 'stall-detector',
      dimension: 'progress',
      action,
      priority: 0, // Coordinator assigns actual priority via getPriority()
      metrics: {
        stallType: type,
        strikes: nextStrikes,
        turnAgeMs: now - (state.activeSince ?? now),
      },
      onAccepted: async () => {
        // 只在被 Coordinator accept 后才推进 strike/cooldown
        state.strikesByType[type] = nextStrikes
        state.interruptedAtByType[type] = now
        // 如果 proposal 是 kill，执行真实 kill 流程（await 完成）
        if (isKill) {
          await this.executeKill(state.sessionId, type)
        }
      },
    }
  }

  /** 通过 ResourceGuard 读取 session cgroup stats */
  private async getSessionStats(
    sessionId: string,
  ): Promise<{ cpuUsageUsec: number; ioStats: Array<{ rbytes: number; wbytes: number }> } | null> {
    if (!this.resourceGuard) return null
    const scope = this.resourceGuard.getScope(sessionId)
    if (!scope) return null
    try {
      const stats = await scope.stats()
      return { cpuUsageUsec: stats.cpuUsageUsec, ioStats: stats.ioStats }
    } catch {
      return null
    }
  }

  /** 执行真实的 kill 流程：scope.kill + registry.close + audit */
  private async executeKill(sessionId: string, type: StallType): Promise<void> {
    const entry = this.registry.get(sessionId)
    const lastRuntimeOutputAt = entry?.lastRuntimeOutputAt ?? 0
    const outputAgeMs = lastRuntimeOutputAt > 0 ? Date.now() - lastRuntimeOutputAt : -1
    // 必须在 cgroup.kill 前封住 registry：Runtime consumer 可能因 kill 立即抛错，
    // 不能让 dead cleanup 抢先写 terminal/删除 entry。
    if (!this.registry.beginClose(sessionId)) return
    const scope = this.resourceGuard?.getScope(sessionId)
    let killSuccess = false
    if (scope) {
      try {
        await scope.kill()
        killSuccess = true
      } catch {
        /* best-effort */
      }
    }
    try {
      await this.registry.close(sessionId, {
        reason: 'stalled',
        closeCause: 'stalled',
        stallType: type,
        lastRuntimeOutputAt,
        outputAgeMs,
        killSuccess,
      })
    } catch {
      /* best-effort */
    }
    this.sessionStates.delete(sessionId)
    this.log(`[StallDetector] killed session ${sessionId} (type=${type})`)
    // 写审计 comment
    if (this.onKillAudit) {
      try {
        await this.onKillAudit(sessionId, {
          stallType: type,
          killSuccess: killSuccess ? 1 : 0,
          lastRuntimeOutputAt,
          outputAgeMs,
          source: 'stall-detector',
        })
      } catch {
        /* best-effort */
      }
    }
  }
}

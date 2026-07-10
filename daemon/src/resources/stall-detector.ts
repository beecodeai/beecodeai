/**
 * StallDetector — turn 进度停滞检测器
 *
 * 独立于 ResourceMonitor（CPU Breaker），检测"turn 长时间无可观测进展"的场景：
 * - quiet-hot：长时间无输出 + CPU 持续 >= 0.8 core → 单线程 CPU 卡死
 * - spam-hot：高频输出 + CPU 热 → 刷屏死循环
 * - quiet-idle：长时间无输出 + CPU/IO 都低 → LLM hang / 等待锁 / 网络超时
 *
 * 只产出 ActionProposal[]，不直接操作 session。
 */

import type { SessionRegistry } from '../session/registry'
import type { ActionProposal } from './coordinator'

// ─── 类型 ──────────────────────────────────────────────────────────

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
  /** spam-hot 最大 strike 数，默认 2 */
  spamHotMaxStrikes?: number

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
    appendCount: number
    ioBytes: number
  } | null

  activeType: StallType | null
  activeSince: number | null

  strikesByType: Record<StallType, number>
  interruptedAtByType: Record<StallType, number | null>
  cooldownUntilByType: Record<StallType, number | null>
}

const _DEFAULT_CONFIG: Required<
  Omit<
    StallDetectorConfig,
    | 'sampleIntervalMs'
    | 'minTurnAgeMs'
    | 'cpuHotPercent'
    | 'ioIdleBytesPerSec'
    | 'spamRateThreshold'
    | 'spamHotWindowMs'
    | 'spamHotMaxStrikes'
    | 'quietHotOutputStallMs'
    | 'quietHotMaxStrikes'
    | 'quietIdleWindowMs'
    | 'quietIdleCooldownMs'
    | 'graceMs'
  >
> &
  StallDetectorConfig = {} as never

// ─── StallDetector ─────────────────────────────────────────────────

export class StallDetector {
  private readonly registry: SessionRegistry
  private readonly config: Required<StallDetectorConfig>
  private readonly sessionStates = new Map<string, SessionStallState>()
  private timer: ReturnType<typeof setInterval> | null = null
  private log: (msg: string) => void

  constructor(
    registry: SessionRegistry,
    config: StallDetectorConfig = {},
    log: (msg: string) => void = console.log,
  ) {
    this.registry = registry
    this.config = {
      sampleIntervalMs: config.sampleIntervalMs ?? 30_000,
      minTurnAgeMs: config.minTurnAgeMs ?? 600_000,
      cpuHotPercent: config.cpuHotPercent ?? 80,
      ioIdleBytesPerSec: config.ioIdleBytesPerSec ?? 10_000,
      spamRateThreshold: config.spamRateThreshold ?? 100,
      spamHotWindowMs: config.spamHotWindowMs ?? 180_000,
      spamHotMaxStrikes: config.spamHotMaxStrikes ?? 2,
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

  // ─── 核心逻辑 ──────────────────────────────────────────────────

  private async sampleAndEvaluate(): Promise<ActionProposal[]> {
    const proposals: ActionProposal[] = []
    const now = Date.now()

    const turnRunningEntries = this.registry.listTurnRunningEntries()

    for (const entry of turnRunningEntries) {
      const sessionId = entry.sessionId
      const turnAge = entry.lastTurnAt ? now - entry.lastTurnAt : -1

      if (turnAge < 0 || turnAge < this.config.minTurnAgeMs) {
        // 短 turn，跳过并清理状态
        this.sessionStates.delete(sessionId)
        continue
      }

      // 获取或创建状态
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

      // 计算信号
      const outputAge = now - Math.max(entry.buffer.lastAppendAt, entry.lastTurnAt ?? 0)

      let cpuPercent = 0
      let ioDelta = 0
      let appendRate = 0

      // Try to read cgroup stats if scope is available
      try {
        const stats = await this.getSessionStats(sessionId)
        if (stats && state.lastSample) {
          const dtSec = (now - state.lastSample.timestamp) / 1000
          if (dtSec > 0) {
            const cpuDelta = stats.cpuUsageUsec - state.lastSample.cpuUsageUsec
            cpuPercent = (cpuDelta / (dtSec * 1_000_000)) * 100

            const ioBytes = stats.ioStats.reduce((s, e) => s + e.rbytes + e.wbytes, 0)
            ioDelta = (ioBytes - state.lastSample.ioBytes) / dtSec

            const acDelta = entry.buffer.appendCount - state.lastSample.appendCount
            appendRate = acDelta / dtSec
          }
        }

        // 更新采样基线（有数据就读）
        if (stats) {
          const ioBytes = stats.ioStats.reduce((s, e) => s + e.rbytes + e.wbytes, 0)
          state.lastSample = {
            timestamp: now,
            cpuUsageUsec: stats.cpuUsageUsec,
            appendCount: entry.buffer.appendCount,
            ioBytes,
          }
        }
      } catch {
        // best-effort
      }

      // 如果无法获取 cgroup 数据，用近似
      if (!state.lastSample) {
        // 第一次采样，建立基线
        const ioBytes = 0
        state.lastSample = {
          timestamp: now,
          cpuUsageUsec: 0,
          appendCount: entry.buffer.appendCount,
          ioBytes,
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
          // quiet-hot：无输出 + CPU hot
          candidate = 'quiet-hot'
        } else if (
          outputAge >= this.config.quietIdleWindowMs &&
          ioDelta < this.config.ioIdleBytesPerSec
        ) {
          // quiet-idle：无输出 + CPU idle + I/O idle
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
          proposals.push(this.makeProposal(state, candidate, now))
        }
      } else if (!candidate) {
        // 恢复：有输出 → 清除状态和 strike
        this.clearStrikes(state)
      }

      // 清理过期状态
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
    if (interruptedAt && now - interruptedAt < this.config.graceMs) {
      return true
    }
    return false
  }

  private shouldTrigger(type: StallType, activeDuration: number): boolean {
    switch (type) {
      case 'spam-hot':
        return activeDuration >= this.config.spamHotWindowMs
      case 'quiet-hot':
        return activeDuration >= this.config.quietHotOutputStallMs
      case 'quiet-idle':
        return activeDuration >= this.config.quietIdleWindowMs
    }
  }

  private clearStrikes(state: SessionStallState): void {
    state.strikesByType = { 'quiet-hot': 0, 'spam-hot': 0, 'quiet-idle': 0 }
    state.activeType = null
    state.activeSince = null
  }

  private makeProposal(state: SessionStallState, type: StallType, now: number): ActionProposal {
    // quiet-idle cooldown check
    if (type === 'quiet-idle') {
      const cooldownUntil = state.cooldownUntilByType['quiet-idle']
      if (cooldownUntil && now < cooldownUntil) {
        // Skip - still in cooldown, return an empty proposal that gets filtered
        return {
          sessionId: state.sessionId,
          source: 'stall-detector',
          dimension: 'progress',
          action: 'interrupt',
          priority: 0, // will be filtered out
          metrics: { stallType: type, cooldown: 1 },
        }
      }
    }

    const isQuietIdle = type === 'quiet-idle'
    const maxStrikes =
      type === 'quiet-hot'
        ? this.config.quietHotMaxStrikes
        : type === 'spam-hot'
          ? this.config.spamHotMaxStrikes
          : 999

    state.strikesByType[type]++
    const strikes = state.strikesByType[type]

    // quiet-idle: never kill, always just interrupt
    const action: 'interrupt' | 'kill' = isQuietIdle
      ? 'interrupt'
      : strikes >= maxStrikes
        ? 'kill'
        : 'interrupt'

    return {
      sessionId: state.sessionId,
      source: 'stall-detector',
      dimension: 'progress',
      action,
      priority: 0, // Coordinator assigns priority
      metrics: {
        stallType: type,
        strikes,
        turnAgeMs: now - (state.activeSince ?? now),
      },
      onAccepted: () => {
        state.interruptedAtByType[type] = now
        if (isQuietIdle) {
          state.cooldownUntilByType['quiet-idle'] = now + this.config.quietIdleCooldownMs
        }
      },
    }
  }

  /** Get cgroup stats for a session */
  private async getSessionStats(
    _sessionId: string,
  ): Promise<{ cpuUsageUsec: number; ioStats: Array<{ rbytes: number; wbytes: number }> } | null> {
    // This is a lightweight wrapper. In production, ResourceGuard provides the scope.
    // For StallDetector, we don't have direct access to scope; we use registry + any available stats.
    // The actual implementation will be wired up via ResourceGuard in server.ts.
    // For now, we return null and rely on approximations.
    return null
  }
}

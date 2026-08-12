/**
 * CircuitBreakerCoordinator — 多检测器 proposal 合并与执行
 *
 * CPU Breaker（ResourceMonitor）和 StallDetector 各自产出 ActionProposal[]，
 * Coordinator 按优先级合并去重后统一执行，避免同 session 重复处置。
 *
 * 优先级：memory/io/pids kill > cpu kill > quiet-hot kill > spam-hot kill > any interrupt
 */

import type { SessionRegistry } from '../session/registry'

// ─── 类型 ──────────────────────────────────────────────────────────

export type ActionProposalSource = 'resource-monitor' | 'stall-detector'

export type ActionProposalDimension = 'cpu' | 'memory' | 'io' | 'pids' | 'progress'

export interface ActionProposal {
  sessionId: string
  source: ActionProposalSource
  dimension: ActionProposalDimension
  action: 'interrupt' | 'kill'
  priority: number
  metrics: Record<string, number | string>
  sustainedMs?: number
  /** 被 accept 后才调用，用于推进 detector 内部 strike/grace 状态 */
  onAccepted?: () => void | Promise<void>
}

// ─── 优先级常量 ────────────────────────────────────────────────────

const PRIORITY_MEMORY_IO_KILL = 100
const PRIORITY_PIDS_KILL = 90
const PRIORITY_CPU_KILL = 80
const PRIORITY_QUIET_HOT_KILL = 70
const PRIORITY_SPAM_HOT_KILL = 60
const PRIORITY_INTERRUPT = 50
const CIRCUIT_CLOSE_DELAY_MS = 300

function getPriority(p: ActionProposal): number {
  if (p.action === 'kill') {
    switch (p.dimension) {
      case 'memory':
      case 'io':
        return PRIORITY_MEMORY_IO_KILL
      case 'pids':
        return PRIORITY_PIDS_KILL
      case 'cpu':
        return PRIORITY_CPU_KILL
      case 'progress': {
        // progress kill 通过 metrics 中的 stallType 细分
        const subType = String(p.metrics.stallType ?? '')
        if (subType === 'quiet-hot') return PRIORITY_QUIET_HOT_KILL
        if (subType === 'spam-hot') return PRIORITY_SPAM_HOT_KILL
        return PRIORITY_SPAM_HOT_KILL
      }
      default:
        return PRIORITY_INTERRUPT + 1
    }
  }
  return PRIORITY_INTERRUPT
}

// ─── Coordinator ───────────────────────────────────────────────────

export class CircuitBreakerCoordinator {
  private readonly registry: SessionRegistry
  private readonly onLog?: (message: string) => void
  private detectors: Array<{
    evaluate: () => Promise<ActionProposal[]>
  }> = []
  private timer: ReturnType<typeof setInterval> | null = null
  private ticking = false

  constructor(registry: SessionRegistry, opts: { onLog?: (message: string) => void } = {}) {
    this.registry = registry
    this.onLog = opts.onLog
  }

  /** 注册检测器（顺序影响同 priority 下的选择） */
  registerDetector(detector: { evaluate: () => Promise<ActionProposal[]> }): void {
    this.detectors.push(detector)
  }

  /** 启动定时 tick */
  start(intervalMs: number): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, intervalMs)
    this.onLog?.(
      `[Coordinator] started, interval=${intervalMs}ms, detectors=${this.detectors.length}`,
    )
  }

  /** 停止定时 tick */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 执行一轮采样与协调。
   *
   * 重入保护：上一轮未结束时本轮直接跳过（打日志），避免 tick 并发进入——
   * 否则并发的 detector.evaluate() 会互相重置 collectionMode/pendingProposals，
   * 导致 action 绕过 Coordinator 直接执行。定时器每轮独立触发，故必须在此兜底。
   */
  async tick(): Promise<ActionProposal[]> {
    if (this.ticking) {
      this.onLog?.('[Coordinator] tick skipped: previous round still running')
      return []
    }
    this.ticking = true
    try {
      // 收集所有 proposal
      const allProposals: ActionProposal[] = []
      for (const d of this.detectors) {
        try {
          const proposals = await d.evaluate()
          allProposals.push(...proposals)
        } catch (err) {
          console.error(`[Coordinator] detector error:`, err)
        }
      }

      if (allProposals.length === 0) return []

      // 按 sessionId 分组，每组只保留最高 priority
      const merged = this.mergeByPriority(allProposals)

      // 执行 accepted 的 proposal
      await this.execute(merged)

      return merged
    } finally {
      this.ticking = false
    }
  }

  /** 合并去重：同一 session 只保留最高 priority 的 proposal */
  private mergeByPriority(proposals: ActionProposal[]): ActionProposal[] {
    const bestBySession = new Map<string, ActionProposal>()

    for (const p of proposals) {
      const existing = bestBySession.get(p.sessionId)
      if (!existing || getPriority(p) > getPriority(existing)) {
        bestBySession.set(p.sessionId, p)
      }
    }

    return [...bestBySession.values()]
  }

  /** 执行合并后的 proposal */
  private async execute(proposals: ActionProposal[]): Promise<void> {
    for (const p of proposals) {
      // 执行前检查 session 是否还存在
      const entry = this.registry.get(p.sessionId)
      if (!entry) continue

      try {
        if (p.action === 'kill') {
          // kill 是强制兜底：先 best-effort interrupt（信号），然后执行 kill
          try {
            await this.registry.interrupt(p.sessionId)
          } catch {
            // interrupt 失败不影响 kill 执行
          }
          await new Promise<void>((resolve) => setTimeout(resolve, CIRCUIT_CLOSE_DELAY_MS))
          // 等待 onAccepted 完成（包含 cgroup drain、必要时 hard kill、close 和审计）
          await p.onAccepted?.()
        } else {
          // interrupt: 执行 SDK 中断信号
          await this.registry.interrupt(p.sessionId)
          // 等待 onAccepted 推进 detector 状态
          await p.onAccepted?.()
        }
      } catch (err) {
        console.error(`[Coordinator] failed to execute action for ${p.sessionId}:`, err)
      }
    }
  }
}

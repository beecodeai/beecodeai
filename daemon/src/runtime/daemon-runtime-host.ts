import { cpus } from 'node:os'
import { getAgent } from '../db/agents'
import { getDatabase } from '../db/database'
import { closeSession, getSession, updateEndedReason } from '../db/sessions'
import {
  getCpuSustainedWindowMs,
  getDaemonCpuQuotaPercent,
  getResourceMonitorIntervalMs,
  getSessionCpuQuotaOfDaemonPercent,
  getStallDetectorCpuHotPercent,
  getStallDetectorGraceMs,
  getStallDetectorIntervalMs,
  getStallDetectorMinTurnAgeMs,
  getStallDetectorQuietHotMaxStrikes,
  getStallDetectorQuietHotOutputStallMs,
  getStallDetectorSpamHotAutoKillEnabled,
  getStallDetectorSpamHotMaxStrikes,
  getStallDetectorSpamHotWindowMs,
  getStallDetectorSpamRateThreshold,
} from '../env-config'
import { broadcastSessionUpdated } from '../handlers/broadcast'
import { handleTaskEvent } from '../handlers/task-event'
import { CircuitBreakerCoordinator } from '../resources/coordinator'
import type { ResourceGuard } from '../resources/resource-guard'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { type AuditInfo, ResourceMonitor } from '../resources/resource-monitor'
import { setResourceMonitor } from '../resources/resource-monitor-singleton'
import { StallDetector } from '../resources/stall-detector'
import { registerManagedRuntimeMetadata } from '../runtime/managed-runtime-registration'
import { getRuntimeManager } from '../runtime/manager'
import { setRuntimeWorkerDaemonBaseUrl } from '../runtime/worker/runtime-worker-factory'
import { toSessionRowOut } from '../services/session-status'
import type { SessionRegistry, SessionRegistryOptions } from '../session/registry'
import { initRegistry } from '../session/registry-instance'

export class DaemonRuntimeHost {
  readonly registry: SessionRegistry
  private resourceMonitor: ResourceMonitor | null = null
  private coordinator: CircuitBreakerCoordinator | null = null
  private stallDetector: StallDetector | null = null

  constructor(idleTimeoutMs?: number) {
    const registryOpts: SessionRegistryOptions = {}
    if (idleTimeoutMs !== undefined) registryOpts.idleTimeoutMs = idleTimeoutMs
    registryOpts.onSessionDead = (sessionId, error) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) {
          updateEndedReason(db, sessionId, 'failed')
          broadcastSessionUpdated(
            toSessionRowOut(this.registry, { ...updated, ended_reason: 'failed' }),
          )
        }
        console.log(`[daemon] session ${sessionId} closed in DB after SDK death: ${error.message}`)
      } catch (cause) {
        console.error(`[daemon] Failed to clean up dead session ${sessionId}:`, cause)
      }
    }
    registryOpts.onTurnError = (sessionId, error) => {
      console.error(`[daemon] session ${sessionId} turn error: ${error.message}`)
    }
    registryOpts.onSessionClosed = (sessionId, closeInfo) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) broadcastSessionUpdated(toSessionRowOut(this.registry, updated))
        console.log(
          `[daemon] session ${sessionId} closed in DB cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
        )
      } catch (cause) {
        console.error(`[daemon] Failed to close session ${sessionId} in DB:`, cause)
      }
    }
    registryOpts.onStatusChange = (sessionId) => {
      try {
        const db = getDatabase()
        const session = getSession(db, sessionId)
        if (session) broadcastSessionUpdated(toSessionRowOut(this.registry, session))
      } catch (cause) {
        console.error(`[daemon] Failed to broadcast status change for ${sessionId}:`, cause)
      }
    }
    this.registry = initRegistry(registryOpts)
    registerManagedRuntimeMetadata(getRuntimeManager())
  }

  getResourceMonitorHealth() {
    return this.resourceMonitor?.getPsiHealth() ?? null
  }

  setDaemonBaseUrl(port: number): void {
    setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${port}`)
  }

  async prepareResources(): Promise<void> {
    const guard = getResourceGuard()
    try {
      await guard.ensureSessionsRoot()
    } catch (error) {
      console.error(
        `[startup] sessions root init failed: ${error instanceof Error ? error.message : error}`,
      )
    }
    try {
      const { removed, skipped } = await guard.cleanupStaleSessionCgroups()
      if (removed > 0 || skipped > 0)
        console.log(
          `[startup] stale session cgroup cleanup: removed=${removed}, skipped=${skipped}`,
        )
    } catch (error) {
      console.error(
        `[startup] stale session cgroup cleanup failed: ${error instanceof Error ? error.message : error}`,
      )
    }
    try {
      await guard.ensureHeavyRoot()
    } catch (error) {
      console.error(
        `[startup] heavy root init failed: ${error instanceof Error ? error.message : error}`,
      )
    }
  }

  stopMonitoring(): void {
    this.coordinator?.stop()
  }

  /** 启动资源监控（总是启动，monitor 内部跳过 Noop/无 active scope） */
  startMonitoring(): void {
    const resourceGuard = getResourceGuard()

    const auditCallback = async (info: AuditInfo): Promise<void> => {
      const dimensionLabels: Record<string, string> = {
        cpu: 'CPU 持续满载',
        memory: '内存持续高压',
        io: 'IO 持续高压',
        pids: '进程数接近上限',
      }
      const label = dimensionLabels[info.dimension] || info.dimension

      const metricLines = Object.entries(info.metrics)
        .map(([k, v]) => `- ${k}: ${typeof v === 'number' ? v.toFixed(1) : v}`)
        .join('\n')

      const cleanupLabel =
        info.cleanupOutcome === 'drained'
          ? '未执行（drain 窗口内自行退出）'
          : info.cleanupOutcome === 'hard-kill-succeeded'
            ? '是'
            : info.cleanupOutcome === 'hard-kill-failed'
              ? '否'
              : '未知'
      const sectionHeader = `⚠️ 资源熔断：你的会话因 **${label}** 被系统终止。`
      const actionLines = [`**处置动作**`, `- 动作: ${info.action}`, `- hard kill: ${cleanupLabel}`]
      const footerLines = [
        `请检查是否有死循环、无限递归、内存泄漏、或资源密集型操作未正常结束。`,
        `修复后重新启动会话即可继续。`,
      ]

      const msg = [
        sectionHeader,
        ``,
        `**会话信息**`,
        `- sessionId: ${info.sessionId}`,
        `- taskId: ${info.taskId}`,
        `- agentId: ${info.agentId}`,
        `- runtime: ${info.runtimeType}`,
        ``,
        `**触发指标**`,
        `- 维度: ${info.dimension}`,
        metricLines,
        `- 持续时长: ${(info.sustainedMs / 1000).toFixed(1)}s`,
        ``,
        ...actionLines,
        ``,
        ...footerLines,
      ].join('\n')

      this.writeResourceBreakerComment(msg, info.taskId)
    }

    this.resourceMonitor = new ResourceMonitor(
      resourceGuard,
      this.registry,
      {
        cpuSustainedWindowMs: getCpuSustainedWindowMs(),
        cpuMaxQuotaCores: this.getCpuMaxQuotaCores(resourceGuard),
      },
      {
        onAudit: auditCallback,
        onLog: (msg) => console.log(msg),
        getRuntimeType: (sessionId) => this.getRuntimeType(sessionId),
      },
    )

    setResourceMonitor(this.resourceMonitor)

    // 创建 StallDetector（进度停滞检测）并设置 kill 审计回调
    this.stallDetector = new StallDetector(this.registry, resourceGuard, {
      sampleIntervalMs: getStallDetectorIntervalMs(),
      minTurnAgeMs: getStallDetectorMinTurnAgeMs(),
      cpuHotPercent: getStallDetectorCpuHotPercent(),
      spamRateThreshold: getStallDetectorSpamRateThreshold(),
      spamHotWindowMs: getStallDetectorSpamHotWindowMs(),
      spamHotMaxStrikes: getStallDetectorSpamHotMaxStrikes(),
      spamHotAutoKillEnabled: getStallDetectorSpamHotAutoKillEnabled(),
      quietHotOutputStallMs: getStallDetectorQuietHotOutputStallMs(),
      quietHotMaxStrikes: getStallDetectorQuietHotMaxStrikes(),
      graceMs: getStallDetectorGraceMs(),
    })
    this.stallDetector.setOnKillAudit(async (sessionId, metrics) => {
      try {
        const db = getDatabase()
        const session = getSession(db, sessionId)
        if (!session) return
        const stallType = (metrics.stallType as string) || 'unknown'
        const msg = [
          '⏸️ 进度停滞：你的会话 turn 长时间无可观测进展，已被系统终止。',
          '',
          `**会话信息**`,
          `- sessionId: ${sessionId}`,
          `- taskId: ${session.task_id}`,
          `- agentId: ${session.agent_id}`,
          '',
          `**触发信息**`,
          `- 停滞类型: ${stallType}`,
          `- hard kill: ${
            metrics.cleanupOutcome === 'drained'
              ? '未执行（drain 窗口内自行退出）'
              : metrics.cleanupOutcome === 'hard-kill-succeeded'
                ? '是'
                : metrics.cleanupOutcome === 'hard-kill-failed'
                  ? '否'
                  : '未知'
          }`,
          `- 最后 RuntimeOutput: ${metrics.lastRuntimeOutputAt || '无'}`,
          `- 无 RuntimeOutput 时长: ${metrics.outputAgeMs ?? '未知'}ms`,
          `- 来源: stall-detector`,
          '',
          '系统不会自动恢复；你可以在检查 raw messages 后主动 reopen 此会话。',
        ].join('\n')
        void handleTaskEvent(
          {
            id: 0,
            task_id: session.task_id,
            type: 'comment',
            author_id: null,
            author_type: 'system',
            author_task_id: null,
            created_at: Date.now(),
            content: msg,
          },
          { wakeAgents: false },
        ).catch(() => {
          /* best-effort */
        })
      } catch {
        /* best-effort */
      }
    })

    // 创建 Coordinator 并注册两个检测器
    this.coordinator = new CircuitBreakerCoordinator(this.registry, {
      onLog: (msg) => console.log(msg),
    })
    this.coordinator.registerDetector(this.resourceMonitor)
    this.coordinator.registerDetector(this.stallDetector)

    // Coordinator 统一调度所有检测器（替代各自的独立 timer）
    try {
      this.coordinator.start(getResourceMonitorIntervalMs())
    } catch (error) {
      this.coordinator.stop()
      throw error
    }
  }

  /** 从 env-config 百分比换算 session CPU 配额核数（daemon% × session% × nproc） */
  private getCpuMaxQuotaCores(_resourceGuard: ResourceGuard): number {
    const daemonPct = getDaemonCpuQuotaPercent()
    const sessionPct = getSessionCpuQuotaOfDaemonPercent()
    return cpus().length * (daemonPct / 100) * (sessionPct / 100)
  }

  /** 获取 session 的 runtimeType（从 DB 查 agent） */
  private getRuntimeType(sessionId: string): string {
    try {
      const db = getDatabase()
      const session = getSession(db, sessionId)
      if (!session) return 'unknown'
      const agent = getAgent(db, session.agent_id)
      return agent?.runtime_type || 'claude'
    } catch {
      return 'unknown'
    }
  }

  /**
   * 写资源熔断审计评论到任务时间线。
   *
   * 专用路径：不复用 markSessionFailed（那有"启动失败"语义）。
   * 走 handleTaskEvent(author_type=system) + closeSession + 广播。
   */
  private writeResourceBreakerComment(content: string, taskId: string): void {
    try {
      void handleTaskEvent(
        {
          id: 0,
          task_id: taskId,
          type: 'comment',
          author_id: null,
          author_type: 'system',
          author_task_id: null,
          created_at: Date.now(),
          content,
        },
        { wakeAgents: false },
      ).catch(() => {
        /* best-effort */
      })
    } catch {
      /* best-effort */
    }
  }
}

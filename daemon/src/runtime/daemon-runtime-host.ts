import { cpus } from 'node:os'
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
import { CircuitBreakerCoordinator } from '../resources/coordinator'
import type { ResourceGuard } from '../resources/resource-guard'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { type AuditInfo, ResourceMonitor } from '../resources/resource-monitor'
import { setResourceMonitor } from '../resources/resource-monitor-singleton'
import { StallDetector } from '../resources/stall-detector'
import { registerManagedRuntimeMetadata } from '../runtime/managed-runtime-registration'
import { getRuntimeManager } from '../runtime/manager'
import { setRuntimeWorkerDaemonBaseUrl } from '../runtime/worker/runtime-worker-factory'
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
      console.error(`[daemon] session ${sessionId} Runtime died: ${error.message}`)
    }
    registryOpts.onTurnError = (sessionId, error) => {
      console.error(`[daemon] session ${sessionId} turn error: ${error.message}`)
    }
    registryOpts.onSessionClosed = (sessionId, closeInfo) => {
      console.log(
        `[daemon] session ${sessionId} Runtime closed cause=${closeInfo.closeCause} status=${closeInfo.status}`,
      )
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

      console.warn(msg)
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
      console.warn(`[stall-detector] session ${sessionId} terminated: ${JSON.stringify(metrics)}`)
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

  private getRuntimeType(_sessionId: string): string {
    return 'unknown'
  }
}

import { cpus } from 'node:os'
import { buildCircuitBreakerNotice } from '../resources/circuit-breaker-notice'
import { CircuitBreakerCoordinator } from '../resources/coordinator'
import {
  DAEMON_CPU_QUOTA_PERCENT,
  RESOURCE_MONITOR_INTERVAL_MS,
  SESSION_CPU_QUOTA_PERCENT,
} from '../resources/limits'
import type { ResourceGuard } from '../resources/resource-guard'
import { getResourceGuard } from '../resources/resource-guard-singleton'
import { ResourceMonitor } from '../resources/resource-monitor'
import { setResourceMonitor } from '../resources/resource-monitor-singleton'
import type { AuditInfo } from '../resources/resource-monitor-types'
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
  private resourceKilledHandler:
    | ((info: { sessionId: number; taskId: number; agentId: number }) => void)
    | undefined

  constructor(idleTimeoutMs?: number) {
    const registryOpts: SessionRegistryOptions = {}
    if (idleTimeoutMs !== undefined) registryOpts.idleTimeoutMs = idleTimeoutMs
    registryOpts.onSessionDead = (sessionId, error) => {
      console.error(`[daemon] session ${sessionId} Runtime died: ${error.message}`)
    }
    registryOpts.onTurnError = (sessionId, error) => {
      // 错误透传：带堆栈，否则只剩一行包装文案，定位不到真实原因（43867 排查教训）。
      const stack =
        error instanceof Error && error.stack
          ? `
${error.stack}`
          : ''
      console.error(`[daemon] session ${sessionId} turn error: ${error.message}${stack}`)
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

  /** 资源监控/停滞检测关闭尝试结束后的本地恢复入口（Daemon composition 注入）。 */
  setResourceKilledHandler(
    handler: (info: { sessionId: number; taskId: number; agentId: number }) => void,
  ): void {
    this.resourceKilledHandler = handler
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
      const cleanupLabel =
        info.cleanupOutcome === 'drained'
          ? 'drained'
          : info.cleanupOutcome === 'hard-kill-succeeded'
            ? 'hard-kill-succeeded'
            : info.cleanupOutcome === 'hard-kill-failed'
              ? 'hard-kill-failed'
              : 'unknown'
      const notice = buildCircuitBreakerNotice({
        dimension: info.dimension,
        metrics: info.metrics,
        sustainedMs: info.sustainedMs,
        action: 'kill',
      })
      console.warn(
        `[resource-breaker] session=${info.sessionId} task=${info.taskId} agent=${info.agentId} dimension=${info.dimension} action=${info.action} cleanup=${cleanupLabel}\n${notice}`,
      )
    }

    this.resourceMonitor = new ResourceMonitor(
      resourceGuard,
      this.registry,
      {
        cpuMaxQuotaCores: this.getCpuMaxQuotaCores(resourceGuard),
      },
      {
        onAudit: auditCallback,
        onLog: (msg) => console.log(msg),
        getRuntimeType: (sessionId) => this.getRuntimeType(sessionId),
        onInterrupt: ({ sessionId, notice }) =>
          this.registry.enqueueSessionNotice(sessionId, notice),
        onKilled: (info) => this.resourceKilledHandler?.(info),
      },
    )

    setResourceMonitor(this.resourceMonitor)

    // 创建 StallDetector（进度停滞检测）并设置 kill 审计回调
    this.stallDetector = new StallDetector(this.registry, resourceGuard)
    this.stallDetector.setOnKillAudit(async (sessionId, metrics) => {
      console.warn(`[stall-detector] session ${sessionId} terminated: ${JSON.stringify(metrics)}`)
    })
    this.stallDetector.setOnInterrupt(({ sessionId, notice }) => {
      this.registry.enqueueSessionNotice(sessionId, notice)
    })
    this.stallDetector.setOnKilled((info) => this.resourceKilledHandler?.(info))

    // 创建 Coordinator 并注册两个检测器
    this.coordinator = new CircuitBreakerCoordinator(this.registry, {
      onLog: (msg) => console.log(msg),
    })
    this.coordinator.registerDetector(this.resourceMonitor)
    this.coordinator.registerDetector(this.stallDetector)

    // Coordinator 统一调度所有检测器（替代各自的独立 timer）
    try {
      this.coordinator.start(RESOURCE_MONITOR_INTERVAL_MS)
    } catch (error) {
      this.coordinator.stop()
      throw error
    }
  }

  /** 按固定百分比换算 session CPU 配额核数（daemon% × session% × nproc） */
  private getCpuMaxQuotaCores(_resourceGuard: ResourceGuard): number {
    const daemonPct = DAEMON_CPU_QUOTA_PERCENT
    const sessionPct = SESSION_CPU_QUOTA_PERCENT
    return cpus().length * (daemonPct / 100) * (sessionPct / 100)
  }

  private getRuntimeType(_sessionId: number): string {
    return 'unknown'
  }
}

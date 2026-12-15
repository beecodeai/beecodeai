export interface DaemonTransport {
  start(): Promise<{ port: number }>
  stop(): Promise<void>
}

export interface ComputerControlPlane {
  start(): Promise<void>
  listenerReady(port: number): void
  stop(): Promise<void>
}

export interface DaemonRuntimeHost {
  setDaemonBaseUrl(port: number): void
  prepareResources(): Promise<void>
  startMonitoring(): void
  stopMonitoring(): void
}

export interface DaemonLifecycleDependencies {
  initializeDatabase(): void
  closeDatabase(): void
  transport: DaemonTransport
  computerControl: ComputerControlPlane
  runtimeHost: DaemonRuntimeHost
  /** 观测采集是旁路：惰性启动、启动失败 fail-open，不阻断 Daemon；stop 关闭已创建的网关。 */
  performance?: { stop(): Promise<void> }
}

export class DaemonLifecycle {
  private readonly dependencies: DaemonLifecycleDependencies
  private databaseInitialized = false
  private transportStarted = false
  private computerControlStarted = false
  private monitoringStarted = false
  private stopPromise: Promise<void> | null = null

  constructor(dependencies: DaemonLifecycleDependencies) {
    this.dependencies = dependencies
  }

  async start(): Promise<void> {
    try {
      this.databaseInitialized = true
      this.dependencies.initializeDatabase()
      this.computerControlStarted = true
      await this.dependencies.computerControl.start()
      this.transportStarted = true
      const address = await this.dependencies.transport.start()
      this.dependencies.runtimeHost.setDaemonBaseUrl(address.port)
      this.dependencies.computerControl.listenerReady(address.port)
      await this.dependencies.runtimeHost.prepareResources()
      this.dependencies.runtimeHost.startMonitoring()
      this.monitoringStarted = true
    } catch (startError) {
      try {
        await this.stop()
      } catch (cleanupError) {
        throw new AggregateError([startError, cleanupError], 'Daemon startup and cleanup failed')
      }
      throw startError
    }
  }

  stop(): Promise<void> {
    if (!this.hasAcquiredResources()) return Promise.resolve()
    if (!this.stopPromise) this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private hasAcquiredResources(): boolean {
    return (
      this.databaseInitialized ||
      this.transportStarted ||
      this.computerControlStarted ||
      this.monitoringStarted ||
      this.dependencies.performance !== undefined
    )
  }

  private async performStop(): Promise<void> {
    const errors: unknown[] = []
    const run = async (action: () => void | Promise<void>): Promise<void> => {
      try {
        await action()
      } catch (error) {
        errors.push(error)
      }
    }

    if (this.computerControlStarted) {
      await run(() => this.dependencies.computerControl.stop())
      this.computerControlStarted = false
    }
    if (this.monitoringStarted) {
      await run(() => this.dependencies.runtimeHost.stopMonitoring())
      this.monitoringStarted = false
    }
    if (this.databaseInitialized) {
      await run(() => this.dependencies.closeDatabase())
      this.databaseInitialized = false
    }
    if (this.transportStarted) {
      await run(() => this.dependencies.transport.stop())
      this.transportStarted = false
    }
    await run(() => this.dependencies.performance?.stop() ?? Promise.resolve())
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Daemon shutdown failed')
  }
}

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { buildApp } from './app-builder'
import { buildId } from './build-id'
import type { ComputerConfigRead } from './computer/config'
import { ComputerControlPlane as ComputerControl } from './computer/control-plane'
import { RuntimeStopCoordinator } from './computer/runtime-stop-coordinator'
import { ComputerStatusReporter } from './computer/status-reporter'
import { scheduleAbnormalExit } from './daemon-process'
import {
  clearDaemonRuntimeState,
  type DaemonRuntimeState,
  readDaemonRuntimeState,
  shouldPublishDaemonRuntimeState,
  writeDaemonRuntimeState,
} from './daemon-runtime-state'
import { closeDatabase, getDatabase } from './db/database'
import { getBeecodeaiDir } from './env-config'
import {
  createLocalModelGatewayService,
  type LocalModelGatewayService,
  setActiveLocalModelGatewayService,
} from './local-model-gateway/service'
import { DAEMON_TASK_SWEEP_INTERVAL_MS } from './resources/limits'
import { setTaskCleanupStatusProvider } from './resources/task-cleanup-singleton'
import { createRouter } from './router-setup'
import { DaemonRuntimeHost as RuntimeHost } from './runtime/daemon-runtime-host'
import { runtimeWorkerRegistry } from './runtime/worker/runtime-worker-registry'
import { createPullRequestExecutionOperations } from './services/pull-request-execution'
import { TaskSweep } from './services/task-sweep'
import { WorkfileService } from './services/workfile-service'
import { SessionCredentialWriter } from './session-manager/credential-writer'
import { SessionServerClient } from './session-manager/server-client'
import { createSessionComposition } from './session-manager/session-composition'
import type { SessionManager } from './session-manager/session-manager'
import { DaemonTransport as Transport } from './transport/daemon-transport'

export interface DaemonConfig {
  /** 监听端口；0 表示由 OS 在 bind 时分配随机可用端口。 */
  port: number
  host: string
  idleTimeoutMs?: number
  computerConfigPath?: string
  /**
   * 运行期端口发布文件；提供时 Daemon 在 listener ready 后原子写入实际端口，
   * 优雅停机时按 instanceId 保护清除。测试/嵌入式构造可省略（不落盘）。
   */
  runtimeStatePath?: string
  onListenerReady?: (port: number) => void
}

const DEFAULT_CONFIG: Pick<DaemonConfig, 'port' | 'host'> = { port: 0, host: '127.0.0.1' }

/**
 * 上一版把凭证按会话落盘在 {dataRoot}/session-materializations（明文，会话终态删）。
 * 现在凭证归 Task Agent、落在任务根内，这个根不再使用；启动时清掉历史明文残留。
 */
function purgeLegacySessionMaterializations(): void {
  try {
    rmSync(join(getBeecodeaiDir(), 'session-materializations'), { recursive: true, force: true })
  } catch (error) {
    console.error('[credential] failed to purge legacy session-materializations:', error)
  }
}
/** 停机时等待状态上报 flush 的显式上限；超时放弃，由 P0/P2 兜底。 */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000

/**
 * 停机顺序不变量：先 drain（Runtime 终止会触发终态上报），
 * 再以有界等待停止状态上报器，避免 daemon 退出被无界上报拖死。
 */
export async function stopDaemonServices(input: {
  stopControl: () => Promise<void>
  stopReporter: (options: { timeoutMs: number }) => Promise<void>
  flushTimeoutMs: number
}): Promise<void> {
  await input.stopControl()
  await input.stopReporter({ timeoutMs: input.flushTimeoutMs })
}

export class Daemon {
  private readonly lifecycle: DaemonLifecycle

  constructor(config?: Partial<DaemonConfig>) {
    const resolved = { ...DEFAULT_CONFIG, ...config }
    const instanceId = randomUUID()
    // 本进程发布过的运行期事实：自愈时原样重写，保证 startedAt 稳定。
    let publishedRuntimeState: DaemonRuntimeState | null = null
    const runtimeHost = new RuntimeHost(resolved.idleTimeoutMs)
    // 观测是旁路：网关惰性启动（首个自配 Provider 会话）；没有任何自配 Provider
    // 会话时零足迹。这里只注册 service，不建库、不监听。
    const performanceService: LocalModelGatewayService = createLocalModelGatewayService()
    setActiveLocalModelGatewayService(performanceService)
    let sessionManager!: SessionManager
    let statusReporter!: ComputerStatusReporter
    let taskSweep: TaskSweep | undefined
    let tunnelApp: Hono | null = null
    let startupComputerConfig: ComputerConfigRead = {
      valid: false,
      issues: ['not started'],
    }
    const stopCoordinator = new RuntimeStopCoordinator({
      beginDrain: () => sessionManager.beginDrain(),
      listActive: () => sessionManager.listRuntimeSessionIds(),
      close: async (sessionId, reason) => {
        await sessionManager.stop({ sessionId: sessionId, reason })
      },
    })
    const computerControl = new ComputerControl({
      configPath: resolved.computerConfigPath ?? join(getBeecodeaiDir(), 'daemon-config.json'),
      instanceId,
      buildId: buildId ?? undefined,
      getApp: () => {
        if (!tunnelApp) throw new Error('Daemon app is not ready')
        return tunnelApp
      },
      stopRuntimes: (reason) => stopCoordinator.drain(reason),
      onRegistered: () => {
        statusReporter.start()
        taskSweep?.start()
        for (const sessionId of sessionManager.listRuntimeSessionIds()) {
          try {
            sessionManager.eventsAvailable(sessionId)
          } catch {
            console.error(`[event-catch-up] register wake failed for session ${sessionId}`)
          }
        }
      },
    })
    purgeLegacySessionMaterializations()
    const credentials = new SessionCredentialWriter()
    sessionManager = createSessionComposition({
      db: getDatabase(),
      registry: runtimeHost.registry,
      getComputerConfig: () => {
        return startupComputerConfig.valid ? structuredClone(startupComputerConfig.config) : null
      },
      materialize: (request, credential, signal) =>
        credentials.materialize(request, credential, signal),
      cleanupCredential: (taskId, credentialId) =>
        credentials.cleanupCredential(taskId, credentialId),
      pruneCredentials: (request, declaredIds) => credentials.prune(request, declaredIds),
      onStatusChanged: () => statusReporter.changed(),
    }).manager
    runtimeHost.setResourceKilledHandler((candidate) => {
      void sessionManager.restartAfterResourceKill(candidate).catch((error) => {
        console.error(
          `[daemon] resource recovery dispatch failed for ${candidate.sessionId}:`,
          error,
        )
      })
    })
    const serverClient = (): SessionServerClient => {
      if (!startupComputerConfig.valid) throw new Error('Computer configuration is unavailable')
      return new SessionServerClient({
        serverUrl: startupComputerConfig.config.serverUrl,
        computerId: startupComputerConfig.config.computerId,
        computerToken: startupComputerConfig.config.computerToken,
      })
    }
    const sweep = new TaskSweep({
      intervalMs: DAEMON_TASK_SWEEP_INTERVAL_MS,
      requestCandidates: (taskIds, signal) => serverClient().cleanupCandidates(taskIds, signal),
      cleanupTask: (taskId) => sessionManager.cleanupTask(taskId),
    })
    taskSweep = sweep
    setTaskCleanupStatusProvider(() => sweep.getStatus())
    statusReporter = new ComputerStatusReporter({
      snapshot: () =>
        sessionManager
          .status(sessionManager.listSessionIds())
          .sessions.map(({ sessionId, lastStatus }) => ({ sessionId, lastStatus })),
      send: ({ reportSeq, sessions }) => serverClient().heartbeat(instanceId, reportSeq, sessions),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      // 运行期发布文件被外部删除/覆盖/端口错误时，在下一个上报周期自愈；
      // 不抢另一个活实例的文件，写失败只记 warning、不阻断上报。
      ensureRuntimeState: () => {
        const path = resolved.runtimeStatePath
        const own = publishedRuntimeState
        if (!path || !own) return
        const current = readDaemonRuntimeState(path)
        if (!shouldPublishDaemonRuntimeState({ current, own })) return
        writeDaemonRuntimeState(path, own)
      },
      onAcknowledged: (sessions) => {
        for (const session of sessions) {
          if (session.lastStatus === 'ended' || session.lastStatus === 'failed')
            sessionManager.acknowledgeStatus(session.sessionId, session.lastStatus)
        }
      },
      onSuperseded: async () => {
        computerControl.markSuperseded()
        sessionManager.beginDrain()
        const errors = await stopCoordinator.drain('daemon_shutdown')
        if (errors.length > 0)
          console.error('[status-report] failed to drain superseded Daemon runtimes:', errors)
      },
      onDeleted: () => computerControl.markDeleted(),
    })
    runtimeHost.registry.subscribeStatus((sessionId, status) => {
      // 会话状态统一 snake，直接透传；turn_error 由 subscribeTurnError 单独处理。
      if (status === 'idle' || status === 'turn_running' || status === 'background_running')
        sessionManager.observeRuntimeStatus(sessionId, status)
    })
    // 终态的唯一驱动是已提交的 SessionTerminated 事实（worker 落库或 daemon 在 worker
    // 死亡时落库），不再由 registry 的 in-process close/dead 事件直接推进状态。
    // daemon 主动 stop 的路径仍由 session-manager.performStop 自己收口（entry 处于 stopping）。
    runtimeHost.registry.subscribeProjectedLifecycle((event) => {
      if (event.type !== 'SessionTerminated') return
      const fact = event.fact
      if (fact.reason === 'dead') {
        sessionManager.observeRuntimeTerminal(
          event.sessionId,
          fact.closeCause ?? fact.closeInfo?.closeCause ?? fact.code ?? 'runtime_failed',
          true,
        )
        return
      }
      sessionManager.observeRuntimeTerminal(event.sessionId, fact.closeInfo?.closeCause ?? 'closed')
    })
    // 仅在终态事实无法落库时触发的回退：把会话收口为 failed，避免静默停留旧状态。
    runtimeHost.registry.subscribeTerminalFallback((sessionId, error) => {
      sessionManager.observeRuntimeTerminal(sessionId, error.code, true)
    })
    runtimeHost.registry.subscribeTurnError((sessionId) => {
      sessionManager.observeRuntimeStatus(sessionId, 'turn_error')
    })
    const app = buildApp({
      registry: runtimeHost.registry,
      sessionManager,
      instanceId,
      router: createRouter({
        getComputerIdentity: () => {
          if (!startupComputerConfig.valid) throw new Error('Computer configuration is unavailable')
          return {
            computerId: startupComputerConfig.config.computerId,
            instanceId,
          }
        },
        getComputerConfig: () =>
          startupComputerConfig.valid ? structuredClone(startupComputerConfig.config) : null,
        acceptanceOperations: {
          getIdentity: () => {
            if (!startupComputerConfig.valid)
              throw new Error('Computer configuration is unavailable')
            return {
              computerId: startupComputerConfig.config.computerId,
              daemonInstanceId: instanceId,
            }
          },
          terminateWorker: (sessionId) => runtimeWorkerRegistry.terminateForAcceptance(sessionId),
          scheduleAbnormalExit,
          scheduleGracefulExit: () => {
            // 只用于验收：走与 SIGTERM 相同的优雅停机（drainRuntimes -> 写 SessionTerminated），
            // 再以非零码退出，让本地 supervisor 像 systemd 一样把 Daemon 拉起来。
            // setImmediate 让当前 HTTP 响应先 flush，否则 close 传输会把响应一起带走，
            // Server 侧误报 OutcomeUnknown。
            setImmediate(() => {
              void this.lifecycle
                .stop()
                .catch((error) => console.error('[acceptance] graceful stop failed:', error))
                .finally(() => process.exit(1))
            })
          },
        },
        sessionManager,
        pullRequestOperations: createPullRequestExecutionOperations({
          resolveWorkdir: (sessionId) => sessionManager.workdir(sessionId),
        }),
        workfileOperations: new WorkfileService((sessionId) => sessionManager.workdir(sessionId)),
        performance: {
          store: () => performanceService.getQueryStore(),
          droppedCount: () => performanceService.getDroppedCount(),
          observeFailuresCount: () => performanceService.getObserveFailureCount(),
        },
      }),
      buildId,
      getResourceMonitorHealth: () => runtimeHost.getResourceMonitorHealth(),
      getComputerControlStatus: () => computerControl.snapshot(),
      getComputerConfig: () =>
        startupComputerConfig.valid ? structuredClone(startupComputerConfig.config) : null,
    })
    tunnelApp = app
    const transport = new Transport({
      host: resolved.host,
      port: resolved.port,
      app,
      registry: runtimeHost.registry,
    })
    this.lifecycle = new DaemonLifecycle({
      initializeDatabase: getDatabase,
      closeDatabase,
      transport,
      computerControl: {
        start: async () => {
          await computerControl.start()
          startupComputerConfig = computerControl.configurationSnapshot()
        },
        listenerReady: (port) => {
          resolved.onListenerReady?.(port)
          if (resolved.runtimeStatePath) {
            publishedRuntimeState = {
              port,
              instanceId,
              pid: process.pid,
              buildId: buildId ?? '',
              startedAt: Date.now(),
            }
            writeDaemonRuntimeState(resolved.runtimeStatePath, publishedRuntimeState)
          }
          computerControl.listenerReady(port)
        },
        stop: async () => {
          try {
            await stopDaemonServices({
              stopControl: async () => {
                await taskSweep?.stop()
                await computerControl.stop()
              },
              stopReporter: (options) => statusReporter.stop(options),
              flushTimeoutMs: SHUTDOWN_FLUSH_TIMEOUT_MS,
            })
          } finally {
            if (resolved.runtimeStatePath) {
              clearDaemonRuntimeState(resolved.runtimeStatePath, instanceId)
            }
          }
        },
      },
      runtimeHost,
      performance: performanceService,
    })
  }

  start(): Promise<void> {
    return this.lifecycle.start()
  }

  stop(): Promise<void> {
    return this.lifecycle.stop()
  }
}

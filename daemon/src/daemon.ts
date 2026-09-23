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
  /** 观测采集是旁路：启动失败必须 fail-open，不阻断 Daemon。 */
  observation?: { start(): Promise<void>; stop(): Promise<void> }
}

export class DaemonLifecycle {
  private readonly dependencies: DaemonLifecycleDependencies
  private databaseInitialized = false
  private transportStarted = false
  private computerControlStarted = false
  private monitoringStarted = false
  private observationStarted = false
  private stopPromise: Promise<void> | null = null

  constructor(dependencies: DaemonLifecycleDependencies) {
    this.dependencies = dependencies
  }

  async start(): Promise<void> {
    try {
      this.databaseInitialized = true
      this.dependencies.initializeDatabase()
      if (this.dependencies.observation) {
        try {
          await this.dependencies.observation.start()
          this.observationStarted = true
        } catch (error) {
          console.error(
            `[observation] gateway start failed, continuing without observation: ${String(error)}`,
          )
        }
      }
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
      this.observationStarted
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
    if (this.observationStarted) {
      await run(() => this.dependencies.observation?.stop() ?? Promise.resolve())
      this.observationStarted = false
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Daemon shutdown failed')
  }
}

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Hono } from 'hono'
import { buildApp } from './app-builder'
import { buildId } from './build-id'
import type { ComputerConfigRead } from './computer/config'
import { ComputerControlPlane as ComputerControl } from './computer/control-plane'
import { RuntimeStopCoordinator } from './computer/runtime-stop-coordinator'
import { ComputerStatusReporter } from './computer/status-reporter'
import { scheduleAbnormalExit } from './daemon-process'
import { clearDaemonRuntimeState, writeDaemonRuntimeState } from './daemon-runtime-state'
import { closeDatabase, getDatabase } from './db/database'
import { getBeecodeaiDir } from './env-config'
import {
  createObservationService,
  isObservationEnabled,
  type ObservationService,
} from './observation/service'
import { createRouter } from './router-setup'
import { DaemonRuntimeHost as RuntimeHost } from './runtime/daemon-runtime-host'
import { runtimeWorkerRegistry } from './runtime/worker/runtime-worker-registry'
import { createPullRequestExecutionOperations } from './services/pull-request-execution'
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
    const runtimeHost = new RuntimeHost(resolved.idleTimeoutMs)
    // 观测是旁路：kill switch 关闭时不创建库/网关；库打开失败也不阻断 Daemon（fail-open）。
    let observationService: ObservationService | undefined
    if (isObservationEnabled()) {
      try {
        observationService = createObservationService()
      } catch (error) {
        console.error(`[observation] init failed, observation disabled: ${String(error)}`)
      }
    }
    let sessionManager!: SessionManager
    let statusReporter!: ComputerStatusReporter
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
        for (const sessionId of sessionManager.listRuntimeSessionIds()) {
          try {
            sessionManager.eventsAvailable(sessionId)
          } catch {
            console.error(`[event-catch-up] register wake failed for session ${sessionId}`)
          }
        }
      },
    })
    const credentialRoot = join(getBeecodeaiDir(), 'session-materializations')
    const credentials = new SessionCredentialWriter(credentialRoot)
    sessionManager = createSessionComposition({
      db: getDatabase(),
      registry: runtimeHost.registry,
      getComputerConfig: () => {
        return startupComputerConfig.valid ? structuredClone(startupComputerConfig.config) : null
      },
      materialize: (request, credential, signal) =>
        credentials.materialize(request, credential, signal),
      rollback: (sessionId) => credentials.rollback(sessionId),
      cleanupCredential: (sessionId, credentialId) =>
        credentials.cleanupCredential(sessionId, credentialId),
      credentialRoot,
      deleteTaskObservations: (taskId) => {
        try {
          observationService?.store.deleteByTask(taskId)
        } catch (error) {
          console.error(`[observation] task cleanup failed for task ${taskId}: ${String(error)}`)
        }
      },
      onStatusChanged: () => statusReporter.changed(),
    }).manager
    statusReporter = new ComputerStatusReporter({
      snapshot: () =>
        sessionManager
          .status(sessionManager.listSessionIds())
          .sessions.map(({ sessionId, lastStatus }) => ({ sessionId, lastStatus })),
      send: ({ reportSeq, sessions }) => {
        if (!startupComputerConfig.valid) throw new Error('Computer configuration is unavailable')
        return new SessionServerClient({
          serverUrl: startupComputerConfig.config.serverUrl,
          computerId: startupComputerConfig.config.computerId,
          computerToken: startupComputerConfig.config.computerToken,
        }).heartbeat(instanceId, reportSeq, sessions)
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
      if (status === 'idle' || status === 'turn-running')
        sessionManager.observeRuntimeStatus(
          sessionId,
          status === 'turn-running' ? 'turn_running' : 'idle',
        )
    })
    // 终态的唯一驱动是已提交的 SessionTerminated 事实（worker 落库或 daemon 在 worker
    // 死亡时落库），不再由 registry 的 in-process close/dead 事件直接推进状态。
    // daemon 主动 stop 的路径仍由 session-manager.performStop 自己收口（entry 处于 stopping）。
    runtimeHost.registry.subscribeProjectedLifecycle((event) => {
      if (event.type !== 'SessionTerminated') return
      const fact = event.fact
      if (fact.reason === 'dead') {
        sessionManager.observeRuntimeTerminal(event.sessionId, fact.code ?? 'runtime_failed', true)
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
        },
        sessionManager,
        pullRequestOperations: createPullRequestExecutionOperations({
          resolveWorkdir: (sessionId) => sessionManager.workdir(sessionId),
        }),
        workfileOperations: new WorkfileService((sessionId) => sessionManager.workdir(sessionId)),
        observation: observationService
          ? {
              store: observationService.store,
              droppedCount: () => observationService?.dropped.count() ?? 0,
            }
          : undefined,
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
            writeDaemonRuntimeState(resolved.runtimeStatePath, {
              port,
              instanceId,
              pid: process.pid,
              buildId: buildId ?? '',
              startedAt: Date.now(),
            })
          }
          computerControl.listenerReady(port)
        },
        stop: async () => {
          try {
            await stopDaemonServices({
              stopControl: () => computerControl.stop(),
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
      observation: observationService,
    })
  }

  start(): Promise<void> {
    return this.lifecycle.start()
  }

  stop(): Promise<void> {
    return this.lifecycle.stop()
  }
}

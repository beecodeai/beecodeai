export interface DaemonTransport {
  start(): Promise<{ port: number }>
  startKeepalive(): void
  stopKeepalive(): void
  stop(): Promise<void>
}

export interface DaemonRuntimeHost {
  setDaemonBaseUrl(port: number): void
  prepareResources(): Promise<void>
  startMonitoring(): void
  stopMonitoring(): void
}

export interface LegacyCenterLifecycle {
  restoreSessions(): Promise<void>
  startSchedulers(): void
  startCleaners(): void
  stopSchedulers(): void
  stopCleaners(): void
}

export interface DaemonLifecycleDependencies {
  initializeDatabase(): void
  closeDatabase(): void
  transport: DaemonTransport
  runtimeHost: DaemonRuntimeHost
  legacyCenter: LegacyCenterLifecycle
}

export class DaemonLifecycle {
  private readonly dependencies: DaemonLifecycleDependencies
  private databaseInitialized = false
  private transportStarted = false
  private keepaliveStarted = false
  private schedulersStarted = false
  private cleanersStarted = false
  private monitoringStarted = false
  private stopPromise: Promise<void> | null = null

  constructor(dependencies: DaemonLifecycleDependencies) {
    this.dependencies = dependencies
  }

  async start(): Promise<void> {
    try {
      this.databaseInitialized = true
      this.dependencies.initializeDatabase()
      this.transportStarted = true
      const address = await this.dependencies.transport.start()
      this.dependencies.runtimeHost.setDaemonBaseUrl(address.port)
      this.dependencies.transport.startKeepalive()
      this.keepaliveStarted = true
      await this.dependencies.runtimeHost.prepareResources()
      await this.dependencies.legacyCenter.restoreSessions()
      this.dependencies.legacyCenter.startSchedulers()
      this.schedulersStarted = true
      this.dependencies.legacyCenter.startCleaners()
      this.cleanersStarted = true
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
      this.keepaliveStarted ||
      this.schedulersStarted ||
      this.cleanersStarted ||
      this.monitoringStarted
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

    if (this.keepaliveStarted) {
      await run(() => this.dependencies.transport.stopKeepalive())
      this.keepaliveStarted = false
    }
    if (this.schedulersStarted) {
      await run(() => this.dependencies.legacyCenter.stopSchedulers())
      this.schedulersStarted = false
    }
    if (this.cleanersStarted) {
      await run(() => this.dependencies.legacyCenter.stopCleaners())
      this.cleanersStarted = false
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
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Daemon shutdown failed')
  }
}

import { createRequire } from 'node:module'
import { buildApp } from './app-builder'
import { closeDatabase, getDatabase } from './db/database'
import { LegacyCenterLifecycle as LegacyCenterLifecycleOwner } from './legacy/legacy-center-lifecycle'
import { createRouter } from './router-setup'
import { DaemonRuntimeHost as RuntimeHost } from './runtime/daemon-runtime-host'
import { DaemonTransport as Transport } from './transport/daemon-transport'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string; dependencies: Record<string, string> }

export interface DaemonConfig {
  port: number
  host: string
  idleTimeoutMs?: number
}

const DEFAULT_CONFIG: Pick<DaemonConfig, 'port' | 'host'> = { port: 9628, host: '0.0.0.0' }

export class Daemon {
  private readonly lifecycle: DaemonLifecycle

  constructor(config?: Partial<DaemonConfig>) {
    const resolved = { ...DEFAULT_CONFIG, ...config }
    const runtimeHost = new RuntimeHost(resolved.idleTimeoutMs)
    const app = buildApp({
      registry: runtimeHost.registry,
      router: createRouter(),
      pkg,
      getResourceMonitorHealth: () => runtimeHost.getResourceMonitorHealth(),
    })
    const transport = new Transport({
      host: resolved.host,
      port: resolved.port,
      app,
      registry: runtimeHost.registry,
    })
    const legacyCenter = new LegacyCenterLifecycleOwner(runtimeHost.registry)
    this.lifecycle = new DaemonLifecycle({
      initializeDatabase: getDatabase,
      closeDatabase,
      transport,
      runtimeHost,
      legacyCenter,
    })
  }

  start(): Promise<void> {
    return this.lifecycle.start()
  }

  stop(): Promise<void> {
    return this.lifecycle.stop()
  }
}

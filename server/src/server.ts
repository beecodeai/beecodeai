import { statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { buildApp } from './app-builder.js'
import { buildId } from './build-id.js'
import { openDatabase, type ServerDatabase } from './db/database.js'
import { createServerDependencies, type ServerDependencies } from './dependencies.js'
import { toNodeHandler } from './http-bridge.js'
import { createRouter } from './router-setup.js'
import { ensureSystemTestRepo } from './system-test-repo.js'
import { attachStreamWebSocket } from './ws-stream.js'

export interface ServerConfig {
  host?: string
  port?: number
  databaseUrl?: string
  attachmentDir?: string
  internalUrl?: string
  daemonTimeoutMs?: number
  schedulerIntervalMs?: number
  autoFollowUpMs?: number
  cleanerIntervalMs?: number
  taskTtlMs?: number
  meilisearchUrl?: string
  meilisearchApiKey?: string
  searchSyncIntervalMs?: number
  searchRequestTimeoutMs?: number
  searchTaskTimeoutMs?: number
  webRoot?: string
}
export class BeeCodeAIServer {
  private database: ServerDatabase | null = null
  private httpServer: Server | null = null
  private dependencies: ServerDependencies | null = null
  private closeWebSocket: (() => Promise<void>) | null = null
  private stopPromise: Promise<void> | null = null
  constructor(private readonly config: ServerConfig = {}) {}
  async start(): Promise<{ host: string; port: number }> {
    if (this.httpServer) throw new Error('ServerAlreadyStarted')
    const webRoot =
      this.config.webRoot ?? (process.env.BEECODEAI_SERVER_ENV === 'prod' ? '/app/web' : undefined)
    if (webRoot) validateWebRoot(webRoot)
    this.database = await openDatabase(this.config.databaseUrl)
    await ensureSystemTestRepo(this.database.orm)
    const dependencies = createServerDependencies(this.database, {
      publicUrl:
        process.env.BEECODEAI_SERVER_PUBLIC_URL ??
        `http://${this.config.host ?? process.env.BEECODEAI_SERVER_HOST ?? '127.0.0.1'}:${this.config.port ?? integerEnv('BEECODEAI_SERVER_PORT', 9630, false)}`,
      ...(() => {
        const internalUrl = this.config.internalUrl ?? process.env.BEECODEAI_SERVER_INTERNAL_URL
        return internalUrl ? { internalUrl } : {}
      })(),
      ...(() => {
        const attachmentDir =
          this.config.attachmentDir ?? process.env.BEECODEAI_SERVER_ATTACHMENT_DIR
        return attachmentDir ? { attachmentDir } : {}
      })(),
      daemonTimeoutMs:
        this.config.daemonTimeoutMs ?? integerEnv('BEECODEAI_SERVER_DAEMON_TIMEOUT_MS', 5000),
      schedulerIntervalMs:
        this.config.schedulerIntervalMs ??
        integerEnv('BEECODEAI_SERVER_SCHEDULER_INTERVAL_MS', 30000),
      autoFollowUpMs:
        this.config.autoFollowUpMs ?? integerEnv('BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS', 900000),
      cleanerIntervalMs:
        this.config.cleanerIntervalMs ?? integerEnv('BEECODEAI_SERVER_CLEANER_INTERVAL_MS', 60000),
      taskTtlMs: this.config.taskTtlMs ?? integerEnv('BEECODEAI_SERVER_TASK_TTL_MS', 0, false),
      ...(() => {
        const meilisearchUrl =
          this.config.meilisearchUrl ?? process.env.BEECODEAI_SERVER_MEILISEARCH_URL
        return meilisearchUrl ? { meilisearchUrl } : {}
      })(),
      ...(() => {
        const meilisearchApiKey =
          this.config.meilisearchApiKey ?? process.env.BEECODEAI_SERVER_MEILISEARCH_API_KEY
        return meilisearchApiKey ? { meilisearchApiKey } : {}
      })(),
      searchSyncIntervalMs:
        this.config.searchSyncIntervalMs ??
        integerEnv('BEECODEAI_SERVER_SEARCH_SYNC_INTERVAL_MS', 500),
      searchRequestTimeoutMs:
        this.config.searchRequestTimeoutMs ??
        integerEnv('BEECODEAI_SERVER_SEARCH_REQUEST_TIMEOUT_MS', 5000),
      searchTaskTimeoutMs:
        this.config.searchTaskTimeoutMs ??
        integerEnv('BEECODEAI_SERVER_SEARCH_TASK_TIMEOUT_MS', 300000),
      ...(buildId ? { buildId } : {}),
    })
    this.dependencies = dependencies
    try {
      await dependencies.computerReachability.start()
      await dependencies.acceptanceEngine.recoverForStartup()
    } catch (error) {
      this.dependencies = null
      await dependencies.computerReachability.stop()
      await dependencies.acceptanceEngine.stop()
      await this.database.close()
      this.database = null
      throw error
    }
    const app = buildApp({
      deps: dependencies,
      router: createRouter(),
      ...(buildId ? { buildId } : {}),
      ...(webRoot ? { webRoot } : {}),
    })
    const httpServer = createServer(toNodeHandler(app, dependencies))
    this.httpServer = httpServer
    this.closeWebSocket = attachStreamWebSocket(httpServer, dependencies).close
    const host = this.config.host ?? process.env.BEECODEAI_SERVER_HOST ?? '0.0.0.0'
    const port = this.config.port ?? integerEnv('BEECODEAI_SERVER_PORT', 9630, false)
    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject)
        httpServer.listen(port, host, () => {
          httpServer.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      await this.closeWebSocket?.()
      this.closeWebSocket = null
      this.httpServer = null
      this.dependencies = null
      await dependencies.computerReachability.stop()
      await dependencies.search.stop()
      await dependencies.acceptanceEngine.stop()
      await dependencies.search.stop()
      await this.database?.close()
      this.database = null
      throw error
    }
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('ServerAddressUnavailable')
    dependencies.acceptanceProductClient.bindBaseUrl(listenerBaseUrl(address.address, address.port))
    await dependencies.coordinator.startup()
    await dependencies.search.start()
    dependencies.scheduler.start()
    dependencies.cleaner.start()
    console.log(`BeeCodeAI Server listening on http://${host}:${address.port}`)
    return { host, port: address.port }
  }
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopPromise = this.stopInternal()
    try {
      await this.stopPromise
    } finally {
      this.stopPromise = null
    }
  }
  private async stopInternal(): Promise<void> {
    const server = this.httpServer
    this.httpServer = null
    await this.dependencies?.scheduler.stop()
    await this.dependencies?.cleaner.stop()
    await this.dependencies?.computerReachability.stop()
    await this.dependencies?.search.stop()
    await this.dependencies?.acceptanceEngine.stop()
    await this.dependencies?.search.stop()
    await this.closeWebSocket?.()
    this.closeWebSocket = null
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    await this.dependencies?.coordinator.stop()
    this.dependencies = null
    await this.database?.close()
    this.database = null
  }
}

function listenerBaseUrl(address: string, port: number): string {
  if (address === '0.0.0.0') return `http://127.0.0.1:${port}`
  if (address === '::') return `http://[::1]:${port}`
  const host = address.includes(':') ? `[${address}]` : address
  return `http://${host}:${port}`
}

function integerEnv(name: string, fallback: number, positive = true): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || (positive ? value <= 0 : value < 0))
    throw new Error(`${name} must be ${positive ? 'a positive' : 'a non-negative'} integer`)
  return value
}

function validateWebRoot(webRoot: string): void {
  const indexPath = join(webRoot, 'index.html')
  try {
    if (statSync(indexPath).isFile()) return
  } catch {}
  throw new Error(`Server Web index.html is missing: ${indexPath}`)
}

import { statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { buildApp } from './app-builder.js'
import { buildId } from './build-id.js'
import { CheckupService } from './checkup.js'
import { parseClientIpMode } from './client-ip.js'
import { DEFAULT_DAEMON_TIMEOUT_MS } from './daemon-client.js'
import { DAEMON_TUNNEL_PATH } from './daemon-tunnel.js'
import { createDatabase, type ServerDatabase } from './db/database.js'
import {
  createServerDependencies,
  SEARCH_TASK_TIMEOUT_MS,
  type ServerDependencies,
} from './dependencies.js'
import { toNodeHandler } from './http-bridge.js'
import { ServerLifecycle } from './lifecycle.js'
import { logCatch } from './log-catch.js'
import { createHttpDispatcher } from './oidc/oidc-dispatch.js'
import { createRouter } from './router-setup.js'
import { SCHEDULER_INTERVAL_MS } from './scheduler.js'
import { SEARCH_ACTIVE_INTERVAL_MS } from './search/search-service.js'
import { createSecretBox } from './secret-box.js'
import { readUsageStatsEnabled } from './server-config.js'
import { readServerDeployment } from './server-deployment.js'
import { readServerId } from './server-id.js'
import { assertReportBuildServerId, SITE_API_ORIGIN } from './site-api-origin.js'
import { DEFAULT_TASK_TTL_SECONDS } from './task-cleanup-routes.js'
import { createStreamUpgradeHandler } from './ws-stream.js'
import { attachUpgradeDispatcher } from './ws-upgrade.js'

const DEFAULT_ARTIFACTS_DIR = '/var/lib/beecodeai-server/artifacts'

export interface ServerConfig {
  host?: string
  port?: number
  databaseUrl?: string
  attachmentDir?: string
  artifactsDir?: string
  internalUrl?: string
  daemonTimeoutMs?: number
  schedulerIntervalMs?: number
  autoFollowUpMs?: number
  taskTtlSeconds?: number
  meilisearchUrl?: string
  meilisearchApiKey?: string
  meilisearchIndex?: string
  searchSyncIntervalMs?: number
  searchRequestTimeoutMs?: number
  searchTaskTimeoutMs?: number
  webRoot?: string
  deployment?: string | null
}
export class BeeCodeAIServer {
  private database: ServerDatabase | null = null
  private httpServer: Server | null = null
  private dependencies: ServerDependencies | null = null
  private closeWebSocket: (() => Promise<void>) | null = null
  private checkup: CheckupService | null = null
  private featuresStarted = false
  private stopPromise: Promise<void> | null = null
  constructor(private readonly config: ServerConfig = {}) {}
  async start(): Promise<{ host: string; port: number }> {
    if (this.httpServer) throw new Error('ServerAlreadyStarted')
    // 报告构建（站点 origin 非空）缺部署身份直接失败：这是部署 bug，不能静默丢上报数据。
    const serverId = readServerId()
    assertReportBuildServerId(SITE_API_ORIGIN, serverId)
    const webRoot =
      this.config.webRoot ??
      process.env.BEECODEAI_SERVER_WEB_ROOT ??
      (process.env.BEECODEAI_SERVER_ENV === 'prod' ? '/app/web' : undefined)
    if (webRoot) validateWebRoot(webRoot)
    const deployment = this.config.deployment ?? readServerDeployment()
    const artifactsRoot =
      this.config.artifactsDir ??
      (process.env.BEECODEAI_SERVER_ARTIFACTS_DIR || DEFAULT_ARTIFACTS_DIR)
    const secretBox = createSecretBox()
    // 只建池、不连库：数据库不在时也要能监听并回答 health。
    // 连接 / 版本 / 迁移 / canary 属于「就绪」，在 ServerLifecycle 第一段异步做（server/src/lifecycle.ts）。
    const database = createDatabase(this.config.databaseUrl)
    this.database = database
    const dependencies = createServerDependencies(database, {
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
        this.config.daemonTimeoutMs ??
        integerEnv('BEECODEAI_SERVER_DAEMON_TIMEOUT_MS', DEFAULT_DAEMON_TIMEOUT_MS),
      schedulerIntervalMs: this.config.schedulerIntervalMs ?? SCHEDULER_INTERVAL_MS,
      autoFollowUpMs:
        this.config.autoFollowUpMs ?? integerEnv('BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS', 900000),
      taskTtlSeconds:
        this.config.taskTtlSeconds ??
        integerEnv('BEECODEAI_SERVER_TASK_TTL', DEFAULT_TASK_TTL_SECONDS, false),
      // Meilisearch 三个值不在这里读 env：env 由配置注册表统一解析（DB > env > 默认），
      // 这里只透传显式构造参数。
      ...(this.config.meilisearchUrl === undefined
        ? {}
        : { meilisearchUrl: this.config.meilisearchUrl }),
      ...(this.config.meilisearchApiKey === undefined
        ? {}
        : { meilisearchApiKey: this.config.meilisearchApiKey }),
      ...(this.config.meilisearchIndex === undefined
        ? {}
        : { meilisearchIndex: this.config.meilisearchIndex }),
      searchSyncIntervalMs: this.config.searchSyncIntervalMs ?? SEARCH_ACTIVE_INTERVAL_MS,
      ...(this.config.searchRequestTimeoutMs === undefined
        ? {}
        : { searchRequestTimeoutMs: this.config.searchRequestTimeoutMs }),
      searchTaskTimeoutMs: this.config.searchTaskTimeoutMs ?? SEARCH_TASK_TIMEOUT_MS,
      ...(buildId ? { buildId } : {}),
      secretBox,
    })
    this.dependencies = dependencies
    // 云端同步是可选能力：未配置时静默（不发请求、不打日志）；失败只记 info。
    if (SITE_API_ORIGIN !== '' && serverId !== null) {
      this.checkup = new CheckupService({
        db: database,
        serverId,
        ...(buildId ? { buildId } : {}),
        origin: SITE_API_ORIGIN,
        isInitialized: () => dependencies.humanAuth.isInitialized(),
        isComputerReachable: (computerId) => dependencies.daemonTransport.isReachable(computerId),
        isUsageStatsEnabled: () => readUsageStatsEnabled(database.orm, secretBox),
      })
    } else {
      this.checkup = null
    }
    const lifecycle = new ServerLifecycle({
      db: database,
      secretBox,
      initializeBootstrap: async () => {
        await dependencies.humanAuth.initializeBootstrap()
      },
      onReady: () => this.startBackgroundFeatures(),
    })
    const checkup = this.checkup
    const app = buildApp({
      ...(checkup ? { ensureFirstReport: () => checkup.ensureFirstReport() } : {}),
      deps: dependencies,
      router: createRouter(),
      health: lifecycle,
      ...(buildId ? { buildId } : {}),
      ...(webRoot ? { webRoot } : {}),
      ...(artifactsRoot ? { artifactsRoot } : {}),
      deployment,
      serverId,
    })
    // OIDC 路径（provider callback / interaction / sso）必须在 toNodeHandler 之前分流：
    // toNodeHandler 会先读完 body 并重建成 Request，而 provider 要从原始 req 读 body。
    const honoHandler = toNodeHandler(app, dependencies, {
      clientIpMode: parseClientIpMode(process.env.BEECODEAI_SERVER_CLIENT_IP_MODE),
    })
    const httpServer = createServer(createHttpDispatcher(dependencies, honoHandler))
    this.httpServer = httpServer
    const streamUpgrade = createStreamUpgradeHandler(dependencies)
    const daemonTunnel = dependencies.daemonTunnel
    attachUpgradeDispatcher(httpServer, {
      '/api/ws/stream': streamUpgrade.handleUpgrade,
      [DAEMON_TUNNEL_PATH]: (req, socket, head) => daemonTunnel.handleUpgrade(req, socket, head),
    })
    this.closeWebSocket = async () => {
      await streamUpgrade.close()
      await daemonTunnel.close()
    }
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
      this.checkup = null
      this.dependencies = null
      await dependencies.search.stop()
      await dependencies.auditRetention.stop()
      await this.database?.close()
      this.database = null
      throw error
    }
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('ServerAddressUnavailable')
    // 启动时试一次就绪；之后每次 health 都会重试（没有定时器，见 lifecycle.ts）。
    // 不 await：迁移可能比监听慢，先让 HTTP 能答 health。
    lifecycle.ensureReady()
    console.log(`BeeCodeAI Server listening on http://${host}:${address.port}`)
    return { host, port: address.port }
  }
  /**
   * ready 之前不启动这些循环：它们各自都会查库 / 走网络，库没就绪时启动只会堆积失败。
   * 每个都独立启动、独立记日志——一项失败不影响其它项，也不影响 ready 本身。
   */
  private startBackgroundFeatures(): void {
    if (this.featuresStarted) return
    this.featuresStarted = true
    const dependencies = this.dependencies
    if (!dependencies) return
    const start = (name: string, run: () => unknown): void => {
      void Promise.resolve()
        .then(run)
        .catch((error: unknown) => logCatch(`startup.${name}`, error))
    }
    // 一次性初始化：只读一次库，把已有状态装进内存 / 交给后台队列。
    start('computerReachability', () => dependencies.computerReachability.start())
    start('coordinator', () => dependencies.coordinator.startup())
    // 周期任务：各自独立自调度，错误在各自循环内收口。
    start('search', () => dependencies.search.start())
    start('scheduler', () => dependencies.scheduler.start())
    start('auditRetention', () => dependencies.auditRetention.start())
    start('giteaSyncWorker', () => dependencies.giteaSyncWorker.start())
    start('checkup', () => this.checkup?.start())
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
    this.checkup?.stop()
    this.checkup = null
    await this.dependencies?.giteaSyncWorker.stop()
    await this.dependencies?.scheduler.stop()
    await this.dependencies?.search.stop()
    await this.dependencies?.auditRetention.stop()
    await this.closeWebSocket?.()
    this.closeWebSocket = null
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    await this.dependencies?.coordinator.stop()
    this.dependencies = null
    this.featuresStarted = false
    await this.database?.close()
    this.database = null
  }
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
  } catch {
    // 任何 stat 失败（ENOENT / EACCES）都按缺失处理，下面同一函数 throw 已带路径，不重复记。
  }
  throw new Error(`Server Web index.html is missing: ${indexPath}`)
}

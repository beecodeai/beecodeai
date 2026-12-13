import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AccessChanges } from './access-changes.js'
import { AuditRetention } from './audit-retention.js'
import { AuthRateLimiter } from './auth-rate-limit.js'
import { buildId as embeddedBuildId } from './build-id.js'
import { CommittedChangePublisher } from './committed-changes.js'
import { ComputerReachabilityService } from './computer-reachability.js'
import { resolveServerArtifactsDir } from './daemon-artifacts.js'
import { DaemonClient, type DaemonTransport } from './daemon-client.js'
import { DaemonTunnelRegistry } from './daemon-tunnel.js'
import { type DaemonUpgradeCatalog, loadDaemonUpgradeCatalog } from './daemon-upgrade.js'
import type { ServerDatabase } from './db/database.js'
import { GiteaSyncWorker } from './gitea-sync-worker.js'
import { GlobalEventPublisher } from './global-events.js'
import { HumanAuthService } from './human-auth.js'
import { HumanSessionRevocations } from './human-session-revocations.js'
import { parsePublicUrls } from './install-addresses.js'
import { OidcService } from './oidc/oidc-service.js'
import { Scheduler } from './scheduler.js'
import { resolveRebuildBatchLimits } from './search/search-rebuild.js'
import {
  SEARCH_ACTIVE_INTERVAL_MS,
  SearchService,
  type SearchSystem,
} from './search/search-service.js'
import { createSecretBox, type SecretBox } from './secret-box.js'
import { readServerConfigRows, resolveServerConfigValue } from './server-config.js'
import { SessionCoordinator } from './session-coordinator.js'
import { StatusProjector } from './status-projector.js'
import { DEFAULT_TASK_TTL_SECONDS, SESSION_STORE_RETENTION_SECONDS } from './task-cleanup-routes.js'
import { TaskEventPublisher } from './task-event-publisher.js'

/** 单次等待 Meilisearch bulk 索引任务的固定上限（10 小时）；足够长，正常重建不会触发。 */
export const SEARCH_TASK_TIMEOUT_MS = 10 * 60 * 60 * 1000

/** 单次 Meilisearch HTTP 请求的固定超时。索引期间 /tasks 轮询会明显变慢，5 秒会误报 request_timeout。 */
export const SEARCH_REQUEST_TIMEOUT_MS = 30_000

export interface ServerDependencyOptions {
  publicUrl?: string
  internalUrl?: string
  /** 部署配置的可选访问地址；缺省读 BEECODEAI_SERVER_PUBLIC_URLS。 */
  publicUrls?: string[]
  attachmentDir?: string
  daemonTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  schedulerIntervalMs?: number
  autoFollowUpMs?: number
  taskTtlSeconds?: number
  /** 会话消息保留期（秒）；缺省 365 天。测试注入小值用。 */
  sessionStoreRetentionSeconds?: number
  search?: SearchSystem
  meilisearchUrl?: string
  meilisearchApiKey?: string
  meilisearchIndex?: string
  searchSyncIntervalMs?: number
  searchRequestTimeoutMs?: number
  searchTaskTimeoutMs?: number
  /** 只读弹窗里的微信二维码图片 URL；空串表示不显示二维码。 */
  readOnlyQrUrl?: string
  buildId?: string
  /** 测试注入的传输替身；生产缺省为反向隧道注册表。 */
  daemonTransport?: DaemonTransport
  /** 测试注入的密钥盒；生产缺省从只读 env `BEECODEAI_SERVER_SECRET_KEY` 构造。 */
  secretBox?: SecretBox
  /** 测试注入的公开入口限流器；生产缺省新建进程内实例。 */
  authRateLimiter?: AuthRateLimiter
  /** 接入器自动升级的目录（启动时读一次清单）。测试注入用小目录；null/缺省见下方构造。 */
  daemonUpgradeCatalog?: DaemonUpgradeCatalog | null
  /** 服务进程启动时间（自动升级的轮次锚点）；测试注入固定值。 */
  startedAt?: number
}
export interface ServerDependencies {
  readonly db: ServerDatabase
  readonly publicUrl: string
  readonly internalUrl: string
  readonly publicUrls: string[]
  readonly attachmentDir: string
  readonly daemonClient: DaemonClient
  readonly daemonTunnel: DaemonTunnelRegistry
  readonly daemonTransport: DaemonTransport
  readonly computerReachability: ComputerReachabilityService
  readonly coordinator: SessionCoordinator
  readonly statusProjector: StatusProjector
  readonly globalEvents: GlobalEventPublisher
  readonly taskEvents: TaskEventPublisher
  readonly scheduler: Scheduler
  readonly committedChanges: CommittedChangePublisher
  readonly taskCleanupTtlSeconds: number
  readonly sessionStoreRetentionSeconds: number
  readonly search: SearchSystem
  readonly humanAuth: HumanAuthService
  readonly humanSessionRevocations: HumanSessionRevocations
  readonly oidc: OidcService
  readonly accessChanges: AccessChanges
  readonly secretBox: SecretBox
  readonly giteaSyncWorker: GiteaSyncWorker
  readonly authRateLimiter: AuthRateLimiter
  readonly auditRetention: AuditRetention
  /** null = 不做自动升级（没有清单或没有 buildId，例如 --without-artifacts 开发包）。 */
  readonly daemonUpgradeCatalog: DaemonUpgradeCatalog | null
  /** 自动升级轮次的锚点：服务进程启动时间。 */
  readonly startedAt: number
  /** 只读弹窗里的微信二维码图片 URL；空串表示不显示二维码。 */
  readonly readOnlyQrUrl: string
}
export function createServerDependencies(
  db: ServerDatabase,
  options: ServerDependencyOptions = {},
): ServerDependencies {
  const publicUrl = (options.publicUrl ?? process.env.BEECODEAI_SERVER_PUBLIC_URL ?? '').replace(
    /\/+$/,
    '',
  )
  if (!publicUrl || !/^https?:\/\//.test(publicUrl))
    throw new Error('BEECODEAI_SERVER_PUBLIC_URL must be an HTTP(S) URL')
  const internalUrl = (
    options.internalUrl ??
    process.env.BEECODEAI_SERVER_INTERNAL_URL ??
    publicUrl
  ).replace(/\/+$/, '')
  if (!internalUrl || !/^https?:\/\//.test(internalUrl))
    throw new Error('BEECODEAI_SERVER_INTERNAL_URL must be an HTTP(S) URL')
  const publicUrls = options.publicUrls ?? parsePublicUrls(process.env.BEECODEAI_SERVER_PUBLIC_URLS)
  const attachmentDir = options.attachmentDir ?? join(process.cwd(), 'data', 'attachments')
  mkdirSync(attachmentDir, { recursive: true })
  const secretBox = options.secretBox ?? createSecretBox()
  const globalEvents = new GlobalEventPublisher()
  const humanSessionRevocations = new HumanSessionRevocations()
  const accessChanges = new AccessChanges()
  const oidc = new OidcService({ orm: db.orm, secretBox, publicUrl })
  const humanAuth = new HumanAuthService(db.orm, {
    publicUrl,
    ...(process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE === undefined
      ? {}
      : { bootstrapCode: process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE }),
    sessionRevocations: humanSessionRevocations,
  })
  // 可达性以执行隧道为唯一权威；惰性 oracle 避免 service 与 registry 的构造循环。
  let tunnelReachable: (computerId: number) => boolean = () => false
  const computerReachability = new ComputerReachabilityService(db.orm, {
    publish: (event) => globalEvents.publish(event),
    isTunnelReachable: (computerId) => tunnelReachable(computerId),
  })
  const taskEvents = new TaskEventPublisher()
  const committedChanges = new CommittedChangePublisher(globalEvents, taskEvents)
  const daemonTunnel = new DaemonTunnelRegistry({
    db,
    committedChanges,
    computerReachability,
    enqueueComputer: (computerId) => coordinator.enqueueComputer(computerId),
    recoverComputer: (computerId) => coordinator.recoverComputer(computerId),
  })
  const daemonTransport: DaemonTransport = options.daemonTransport ?? daemonTunnel
  tunnelReachable = (computerId) => daemonTransport.isReachable(computerId)
  const daemonClient = new DaemonClient({
    ...(options.daemonTimeoutMs === undefined ? {} : { timeoutMs: options.daemonTimeoutMs }),
    transport: daemonTransport,
  })
  const statusProjector = new StatusProjector(db.orm, committedChanges, (computerId, at) =>
    computerReachability.notePersistedEvidence(computerId, at),
  )
  const coordinator = new SessionCoordinator(
    db.orm,
    daemonClient,
    options.retryBaseMs,
    options.retryMaxMs,
    Math.random,
  )
  const scheduler = new Scheduler(db.orm, {
    wakeTask: (taskId) => coordinator.wakeTask(taskId),
    enqueueTask: (taskId) => coordinator.enqueueTask(taskId),
    autoFollowUpMs: options.autoFollowUpMs ?? 15 * 60_000,
    committedChanges,
    ...(options.schedulerIntervalMs === undefined
      ? {}
      : { intervalMs: options.schedulerIntervalMs }),
  })
  const taskCleanupTtlSeconds = options.taskTtlSeconds ?? DEFAULT_TASK_TTL_SECONDS
  const sessionStoreRetentionSeconds =
    options.sessionStoreRetentionSeconds ?? SESSION_STORE_RETENTION_SECONDS
  const search =
    options.search ??
    new SearchService(db.orm, {
      attachmentDir,
      // 显式构造参数（测试/嵌入）优先；env 由配置注册表统一读取，这里不再另读一遍。
      ...(options.meilisearchUrl === undefined ? {} : { url: options.meilisearchUrl }),
      ...(options.meilisearchApiKey === undefined ? {} : { apiKey: options.meilisearchApiKey }),
      ...(options.meilisearchIndex === undefined ? {} : { indexName: options.meilisearchIndex }),
      // 运行时配置来源：数据库行 > 环境变量 > 默认；显式构造参数最优先。
      // 存在这一来源后，APP 改配置只需一次 serverConfig/update 就能立即生效。
      configSource: async () => {
        const rows = await readServerConfigRows(db.orm, secretBox)
        const read = (key: string) => resolveServerConfigValue(key, rows, process.env).value
        return {
          url: options.meilisearchUrl ?? read('BEECODEAI_SERVER_MEILISEARCH_URL'),
          apiKey: options.meilisearchApiKey ?? read('BEECODEAI_SERVER_MEILISEARCH_API_KEY'),
          indexName: options.meilisearchIndex ?? read('BEECODEAI_SERVER_MEILISEARCH_INDEX'),
        }
      },
      syncIntervalMs: options.searchSyncIntervalMs ?? SEARCH_ACTIVE_INTERVAL_MS,
      // 部署级配置：Meilisearch 容器的内存上限（MiB），只用于决定重建批次大小。
      rebuildBatchLimits: resolveRebuildBatchLimits(
        Number(process.env.BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB ?? ''),
      ),
      requestTimeoutMs: options.searchRequestTimeoutMs ?? SEARCH_REQUEST_TIMEOUT_MS,
      taskTimeoutMs: options.searchTaskTimeoutMs ?? SEARCH_TASK_TIMEOUT_MS,
    })
  return {
    db,
    publicUrl,
    internalUrl,
    publicUrls,
    attachmentDir,
    daemonClient,
    daemonTunnel,
    daemonTransport,
    computerReachability,
    coordinator,
    statusProjector,
    globalEvents,
    taskEvents,
    scheduler,
    committedChanges,
    taskCleanupTtlSeconds,
    sessionStoreRetentionSeconds,
    search,
    humanAuth,
    humanSessionRevocations,
    oidc,
    accessChanges,
    secretBox,
    giteaSyncWorker: new GiteaSyncWorker(db.orm, secretBox),
    authRateLimiter: options.authRateLimiter ?? new AuthRateLimiter(),
    auditRetention: new AuditRetention(db.orm),
    daemonUpgradeCatalog:
      options.daemonUpgradeCatalog === undefined
        ? loadDaemonUpgradeCatalog({
            artifactsRoot: resolveServerArtifactsDir(),
            // 与 24 小时上报同一个来源：编译期注入的 buildId（server.ts 也把它传给 CheckupService）。
            buildId: options.buildId ?? embeddedBuildId,
          })
        : options.daemonUpgradeCatalog,
    readOnlyQrUrl:
      options.readOnlyQrUrl ?? (process.env.BEECODEAI_SERVER_READONLY_QR_URL ?? '').trim(),
    startedAt: options.startedAt ?? Date.now(),
  }
}

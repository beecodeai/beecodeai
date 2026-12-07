import { asc, count, desc, eq, gt, min, sql } from 'drizzle-orm'
import type { ServerOrm } from '../db/database.js'
import { searchOutbox, searchRebuilds } from '../db/schema.js'
import { logCatch } from '../log-catch.js'
import { buildIndexName, resolveIndexName } from './index-name.js'
import {
  type MeilisearchBulkProgress,
  MeilisearchClient,
  type MeilisearchSearchResult,
} from './meilisearch-client.js'
import type { SearchDocument } from './search-documents.js'
import { type RebuildBatchLimits, runSearchRebuild } from './search-rebuild.js'
import { SearchOutboxWorker } from './search-worker.js'

export type SearchState = 'normal' | 'degraded' | 'rebuilding' | 'unavailable'

/** 单次 tick 的默认超时（不含重建）：超过就让出 tick，避免一次挂住的请求永久阻塞消费。 */
const DEFAULT_TICK_TIMEOUT_MS = 60_000

/** 有工作时的消费间隔：用户刚写的内容 ≤0.5s 进索引。 */
export const SEARCH_ACTIVE_INTERVAL_MS = 500
/** 连续空闲时的最大间隔：空闲后第一条新内容最坏 10s 进索引（产品自身的延迟口径是 30s）。 */
export const SEARCH_IDLE_MAX_INTERVAL_MS = 10_000

/** 超时哨兵：区分"真的没有排队重建"（空数组）与"顶部查询超时"。 */
const TICK_TIMEOUT = Symbol('search-tick-timeout')

/** 配置错误的可区分原因：`missing` = 未提供 URL/KEY，`invalid` = 索引名非法。 */
export type SearchConfigError = 'invalid' | 'missing'

export type SearchRebuildOperation = {
  id: number
  status: string
  phase: string | null
  totalTasks: number
  processedTasks: number
  indexedDocuments: number
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  lastError: string | null
}

/** searchRebuilds 行的显式投影：不下发内部 indexName。 */
export function searchRebuildOperation(
  row: typeof searchRebuilds.$inferSelect,
): SearchRebuildOperation {
  return {
    id: Number(row.id),
    status: row.status,
    phase: row.phase,
    totalTasks: row.totalTasks,
    processedTasks: row.processedTasks,
    indexedDocuments: row.indexedDocuments,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    lastError: row.lastError,
  }
}

export type SearchStatus = {
  state: SearchState
  meilisearch: {
    available: boolean
    version: string | null
    activeIndex: boolean
    documentCount: number
    /** 当前生效的索引名（未配置时为默认 `tasks`）。 */
    indexName: string
    /** 非空表示配置有问题：搜索不可用，且原因可区分。 */
    configError: SearchConfigError | null
  }
  outbox: {
    pendingDocuments: number
    oldestPendingAt: number | null
    failedDocuments: number
    lastError: string | null
  }
  rebuild: SearchRebuildOperation | null
  /** bulk 阶段的实时索引进度；非 bulk 阶段或读取失败时为 null。 */
  rebuildProgress: MeilisearchBulkProgress | null
}

export interface SearchSystem {
  readonly configured: boolean
  /**
   * 重新解析运行时配置（数据库 > 环境 > 默认）并在变化时重建客户端。
   * 由 `serverConfig/update` 在提交成功后调用，做到"APP 改完立即生效"。
   */
  reloadConfig(): Promise<void>
  start(): Promise<void>
  stop(): Promise<void>
  search(input: {
    query: string
    teamIds?: number[]
    createdAtFrom?: number
    createdAtTo?: number
    offset: number
    highlightStart: string
    highlightEnd: string
  }): Promise<MeilisearchSearchResult>
  status(): Promise<SearchStatus>
  requestRebuild(): Promise<typeof searchRebuilds.$inferSelect>
  health(): { state: SearchState; pendingDocuments: number; oldestPendingAt: number | null }
}

export interface SearchIndexClient {
  /** 活跃索引名：重建与 outbox 均从此读取，避免各处硬编码。 */
  readonly indexName: string
  search(input: Parameters<SearchSystem['search']>[0]): Promise<MeilisearchSearchResult>
  addDocuments(indexUid: string, documents: SearchDocument[]): Promise<number>
  enqueueDocuments(indexUid: string, documents: SearchDocument[]): Promise<number>
  waitTasks(taskUids: number[]): Promise<void>
  bulkProgress(indexUid: string): Promise<MeilisearchBulkProgress | null>
  createIndex(indexUid: string): Promise<number>
  updateSettings(indexUid: string): Promise<number>
  sampleDocument(): Promise<Record<string, unknown> | null>
  swapIndexes(first: string, second: string): Promise<number>
  deleteIndex(indexUid: string): Promise<number>
  indexExists(indexUid: string): Promise<boolean>
  status(): Promise<{ version: string; documentCount: number; activeIndex: boolean }>
}

export class SearchService implements SearchSystem {
  private configuredValue: boolean
  /** 解析后的活跃索引名；非法配置时回落默认名但整体视为未配置。 */
  private indexName: string
  private configError: SearchConfigError | null
  private client: SearchIndexClient | null
  private worker: SearchOutboxWorker | null
  /** 当前生效的传输参数签名，用于判断重载后是否真的需要重建客户端。 */
  private settingsSignature: string | null = null
  /** 注入的客户端（测试/嵌入场景）：存在时不参与重建，且视为已配置。 */
  private readonly injectedClient: SearchIndexClient | null
  private timer: NodeJS.Timeout | null = null
  private started = false
  private running: Promise<void> | null = null
  /** 连续空闲轮数：0 = 有工作，>0 时按指数退避，直到 idleMaxIntervalMs。 */
  private idleTicks = 0
  /** 跑动中被外部 kick：本轮结束后立刻续排，保证不丢调度。 */
  private kicked = false
  private activeIndex = false
  /** 当前 tick 阶段、进入时间、进入该阶段的调用栈：只用于超时日志定位。 */
  private tickPhase: string | null = null
  private tickPhaseStartedAt: number | null = null
  private tickPhaseStack: string | undefined
  /** 索引结构检查失败后的下次重试时间；null = 当前无需重试。 */
  private schemaRetryAt: number | null = null
  /** 最近一次 settings/sample 检查是否失败；health 必须可见，不能静默 normal。 */
  private schemaError = false
  /** 本次配置下已成功完成一次 settings/sample 检查；避免每个 tick 都打 Meilisearch。 */
  private schemaChecked = false
  /** 已因“最新重建失败”触发过恢复重建的 rebuild id，避免每个 tick 反复建。 */
  private schemaRecoveryRebuildId: number | null = null
  /** 同一次重建的最近一次 bulk 进度，用于保证只增不减。 */
  private lastBulkProgress: { rebuildId: number; value: MeilisearchBulkProgress } | null = null
  private healthSnapshot: ReturnType<SearchSystem['health']> = {
    state: 'unavailable',
    pendingDocuments: 0,
    oldestPendingAt: null,
  }

  constructor(
    private readonly db: ServerOrm,
    private readonly options: {
      url?: string
      apiKey?: string
      /** 原始配置值（可为未配置）；解析与校验见 `resolveIndexName`。 */
      indexName?: string
      /** 附件正文读取根目录：worker 与 rebuild 读取 Markdown 附件用。 */
      attachmentDir: string
      /** 有工作时的消费间隔（测试注入小值）。 */
      syncIntervalMs: number
      /** 连续空闲时的间隔上限；省略时取 max(syncIntervalMs, 10s)。 */
      idleMaxIntervalMs?: number
      /** 重建批次上限；省略时用默认 16 MiB / 1000 篇。 */
      rebuildBatchLimits?: RebuildBatchLimits
      requestTimeoutMs: number
      taskTimeoutMs: number
      /**
       * 单次 tick 的超时上限（不含重建）。超过就让出本次 tick（文档写入幂等，未完成的
       * 工作项留在 outbox 下次重试），避免一次挂住的 DB/网络请求永久占住 tick。
       */
      tickTimeoutMs?: number
      client?: SearchIndexClient
      /** 运行时配置来源（数据库 + 环境变量）；省略时只用构造参数。 */
      configSource?: () => Promise<{ url?: string; apiKey?: string; indexName?: string }>
      now?: () => number
    },
  ) {
    this.indexName = resolveIndexName(options.indexName).indexName
    this.configuredValue = false
    this.configError = null
    this.injectedClient = options.client ?? null
    this.client = this.injectedClient
    this.worker = this.injectedClient
      ? new SearchOutboxWorker(db, this.injectedClient, {
          indexName: this.injectedClient.indexName,
          attachmentDir: options.attachmentDir,
        })
      : null
    this.applySettings({
      ...(options.url === undefined ? {} : { url: options.url }),
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.indexName === undefined ? {} : { indexName: options.indexName }),
    })
  }

  get configured(): boolean {
    return this.configuredValue
  }

  /**
   * 把一组传输参数变成生效状态。索引名非法或缺少 URL/KEY 时整体视为未配置，
   * 而不是拿默认名去读写别人的索引。返回是否真的发生了变化。
   */
  private applySettings(settings: { url?: string; apiKey?: string; indexName?: string }): boolean {
    const signature = `${settings.url ?? ''}\u0000${settings.apiKey ?? ''}\u0000${settings.indexName ?? ''}`
    if (signature === this.settingsSignature) return false
    const resolved = resolveIndexName(settings.indexName)
    const transportConfigured =
      this.injectedClient !== null || Boolean(settings.url && settings.apiKey)
    this.indexName = resolved.indexName
    this.configError = resolved.ok ? (transportConfigured ? null : 'missing') : 'invalid'
    this.configuredValue = transportConfigured && resolved.ok
    if (this.client instanceof MeilisearchClient || this.client === null) {
      this.client = this.configuredValue
        ? new MeilisearchClient({
            url: settings.url as string,
            apiKey: settings.apiKey as string,
            indexName: this.indexName,
            timeoutMs: this.options.requestTimeoutMs,
            taskTimeoutMs: this.options.taskTimeoutMs,
          })
        : null
      this.worker = this.client
        ? new SearchOutboxWorker(this.db, this.client, {
            indexName: this.indexName,
            attachmentDir: this.options.attachmentDir,
          })
        : null
      this.activeIndex = false
    }
    this.schemaChecked = false
    this.schemaError = false
    this.schemaRetryAt = null
    this.schemaRecoveryRebuildId = null
    this.settingsSignature = signature
    return true
  }

  async reloadConfig(): Promise<void> {
    if (!this.options.configSource) return
    const changed = await this.refreshConfigFromSource()
    if (this.client && this.started) {
      if (changed) {
        // 配置真的变了（含"已配置 → 已配置"：只换 URL/密钥/索引名）：必须重探活跃索引。
        // 只在"未配置 → 已配置"时探测，会让运行中的热切换把 outbox 永久停住，
        // 直到有人读取 status 或重启。消费用非阻塞 tick：不把一次长重建/慢写入
        // 变成配置接口的等待时间。
        await this.probeActiveIndex()
        this.kick()
      }
    } else if (!this.client && this.timer) {
      // 已配置 → 未配置：停 timer、状态回 unavailable。
      clearTimeout(this.timer)
      this.timer = null
      this.activeIndex = false
    }
    await this.refreshHealth()
  }

  /** 从运行时配置来源重新解析设置；读取失败按"未配置"降级，不抛出。返回是否变化。 */
  private async refreshConfigFromSource(): Promise<boolean> {
    if (!this.options.configSource) return false
    let settings: { url?: string; apiKey?: string; indexName?: string } = {}
    try {
      settings = await this.options.configSource()
    } catch {
      settings = {}
    }
    return this.applySettings(settings)
  }

  /**
   * 外部触发（启动、重建请求、配置变更）：清掉已排的 timer 并尽快跑一轮。
   * 正在跑时不另起一条链，交给本轮的 finally 立即续排。
   */
  private kick(): void {
    if (!this.started || !this.client) return
    this.idleTicks = 0
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.running) {
      this.kicked = true
      return
    }
    // 直接跑一轮（与旧 setInterval 路径的首轮一致），下一轮由 finally 续排。
    this.tick()
  }

  /** 自调度下一轮；stop() 或未配置时不排。 */
  private schedule(delayMs: number): void {
    if (!this.started || !this.client) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
    }, delayMs)
    this.timer.unref?.()
  }

  private idleIntervalMs(): number {
    const active = this.options.syncIntervalMs
    const max = this.options.idleMaxIntervalMs ?? Math.max(active, SEARCH_IDLE_MAX_INTERVAL_MS)
    if (this.idleTicks === 0) return active
    return Math.min(max, active * 2 ** this.idleTicks)
  }

  private async probeActiveIndex(): Promise<void> {
    if (!this.client) {
      this.activeIndex = false
      return
    }
    try {
      this.activeIndex = await this.client.indexExists(this.indexName)
    } catch {
      this.activeIndex = false
      return
    }
    if (this.activeIndex) return
    // 索引不存在就建出来：否则 outbox 永远发不出去，新部署（含手机首次启动）会一直显示
    // 搜索不可用，要等用户手动点一次「重建索引」。
    try {
      await this.client.createIndex(this.indexName)
      this.activeIndex = true
    } catch {
      // 并发下可能已被别的实例建好；失败只探测，不静默当成可用。
      try {
        this.activeIndex = await this.client.indexExists(this.indexName)
      } catch {
        this.activeIndex = false
      }
    }
  }

  async start(): Promise<void> {
    this.started = true
    // 先加载运行时配置（数据库 > 环境 > 默认）：DB 里配置好、env 为空时也必须生效。
    await this.refreshConfigFromSource()
    if (!this.client || this.timer) return
    await this.db
      .update(searchRebuilds)
      .set({
        status: 'failed',
        finishedAt: this.now(),
        updatedAt: this.now(),
        lastError: 'server_restarted',
      })
      .where(eq(searchRebuilds.status, 'running'))
    await this.probeActiveIndex()
    this.schemaRetryAt = null
    this.schemaError = false
    this.schemaChecked = false
    this.schemaRecoveryRebuildId = null
    await this.ensureIndexSchema()
    await this.refreshHealth()
    // 非阻塞消费：搜索是可降级能力，start() 不能被一次重建/慢写入拖住 Server 启动。
    this.kick()
  }

  async stop(): Promise<void> {
    this.started = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.running
  }

  /** 当前索引名下的最新一次重建（换索引名后旧名记录不影响当前状态）。 */
  private async latestRebuild() {
    const [row] = await this.db
      .select()
      .from(searchRebuilds)
      .where(eq(searchRebuilds.indexName, this.indexName))
      .orderBy(desc(searchRebuilds.id))
      .limit(1)
    return row ?? null
  }

  /**
   * 启动/重试时检查索引结构：settings → 最新重建失败 → sample。
   * 失败只置 degraded + nextRetryAt，不把“读不到”当空索引，也不用它触发重建。
   * 只有“文档缺 teamId”或“当前索引最新重建失败（混合索引）”才触发重建。
   */
  private async ensureIndexSchema(): Promise<void> {
    if (!this.client || !this.activeIndex) return
    if (this.schemaChecked && !this.schemaError) return
    if (this.schemaRetryAt !== null && this.now() < this.schemaRetryAt) return
    try {
      await this.client.updateSettings(this.indexName)
      const latest = await this.latestRebuild()
      if (latest && (latest.status === 'queued' || latest.status === 'running')) {
        this.schemaError = false
        this.schemaChecked = true
        this.schemaRetryAt = null
        return
      }
      if (latest?.status === 'failed') {
        // 失败重建可能留下“部分文档有 teamId、部分没有”的混合索引；单条 sample 会误判。
        if (this.schemaRecoveryRebuildId !== Number(latest.id)) {
          this.schemaRecoveryRebuildId = Number(latest.id)
          await this.requestRebuild()
        }
        this.schemaError = false
        this.schemaChecked = true
        this.schemaRetryAt = null
        return
      }
      const doc = await this.client.sampleDocument()
      if (doc && (!('teamId' in doc) || !('repoId' in doc))) await this.requestRebuild()
      this.schemaError = false
      this.schemaChecked = true
      this.schemaRetryAt = null
    } catch (error) {
      this.schemaError = true
      this.schemaChecked = false
      this.schemaRetryAt = this.now() + 30_000
      console.error('[search] index schema check failed; retry scheduled', {
        indexName: this.indexName,
        error,
      })
    }
  }

  async search(input: Parameters<SearchSystem['search']>[0]): Promise<MeilisearchSearchResult> {
    if (!this.client || !this.activeIndex) throw new Error('SearchUnavailable')
    return this.client.search(input)
  }

  async status(): Promise<SearchStatus> {
    const outbox = await this.outboxStatus()
    const rebuild = await this.latestRebuild()
    const rebuildProgress = await this.readRebuildProgress(rebuild ?? null)
    if (!this.client)
      return {
        state: 'unavailable',
        meilisearch: {
          available: false,
          version: null,
          activeIndex: false,
          documentCount: 0,
          indexName: this.indexName,
          configError: this.configError,
        },
        outbox,
        rebuild: rebuild ? searchRebuildOperation(rebuild) : null,
        rebuildProgress,
      }
    try {
      const meilisearch = await this.client.status()
      this.activeIndex = meilisearch.activeIndex
      const rebuilding = rebuild?.status === 'queued' || rebuild?.status === 'running'
      const rebuildFailed = rebuild?.status === 'failed'
      const delayed = this.isDelayed(outbox.oldestPendingAt)
      return {
        state: !meilisearch.activeIndex
          ? 'unavailable'
          : rebuilding
            ? 'rebuilding'
            : this.schemaError || rebuildFailed || outbox.failedDocuments > 0 || delayed
              ? 'degraded'
              : 'normal',
        meilisearch: {
          available: true,
          ...meilisearch,
          indexName: this.indexName,
          configError: this.configError,
        },
        outbox,
        rebuild: rebuild ? searchRebuildOperation(rebuild) : null,
        rebuildProgress,
      }
    } catch {
      return {
        state: 'unavailable',
        meilisearch: {
          available: false,
          version: null,
          activeIndex: false,
          documentCount: 0,
          indexName: this.indexName,
          configError: this.configError,
        },
        outbox,
        rebuild: rebuild ? searchRebuildOperation(rebuild) : null,
        rebuildProgress,
      }
    }
  }

  async requestRebuild(): Promise<typeof searchRebuilds.$inferSelect> {
    if (!this.client) throw new Error('SearchUnavailable')
    const at = this.now()
    try {
      const [created] = await this.db
        .insert(searchRebuilds)
        .values({ status: 'queued', indexName: this.indexName, createdAt: at, updatedAt: at })
        .returning()
      if (!created) throw new Error('Search rebuild insert returned no row')
      this.kick()
      return created
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const [active] = await this.db
        .select()
        .from(searchRebuilds)
        .where(sql`${searchRebuilds.status} IN ('queued', 'running')`)
        .orderBy(asc(searchRebuilds.id))
        .limit(1)
      if (!active) throw error
      return active
    }
  }

  /** 返回本轮是否有工作（重建或 outbox 行）；调度器据此决定回到快档还是继续退避。 */
  async processOnce(): Promise<boolean> {
    if (!this.client) return false
    // 顶部查询也受超时保护：它挂住同样会让 this.running 永不释放、outbox 不再消费。
    const queued = await this.withTickTimeout('queuedRebuild', () =>
      this.db
        .select()
        .from(searchRebuilds)
        .where(eq(searchRebuilds.status, 'queued'))
        .orderBy(asc(searchRebuilds.id))
        .limit(1),
    )
    if (queued === TICK_TIMEOUT) return false
    const [rebuild] = queued
    if (rebuild) {
      // 重建可能跑十几分钟：整段放行，不套 tick 超时。
      await runSearchRebuild(
        this.db,
        this.client,
        rebuild,
        this.options.attachmentDir,
        () => this.now(),
        this.options.rebuildBatchLimits,
      )
      const [finished] = await this.db
        .select({ status: searchRebuilds.status, indexName: searchRebuilds.indexName })
        .from(searchRebuilds)
        .where(eq(searchRebuilds.id, rebuild.id))
        .limit(1)
      // 只有"该次重建写入的索引名 == 当前配置索引名"时才认为活跃索引可用，否则会把
      // 换名后"新索引不存在"误判为可用，搜索打到不存在的索引而不是干净的 SearchUnavailable。
      const finishedIndex = finished?.indexName
      if (finished?.status === 'succeeded' && finishedIndex === this.indexName)
        this.activeIndex = true
      // 重建本体不受超时约束，但收尾的健康检查是快查询，仍套超时保护，
      // 避免它挂住时 this.running 不释放。
      await this.withTickTimeout('refreshHealth', () => this.refreshHealth())
      return true
    }
    // 非重建阶段整段受同一个超时保护：ensureIndexSchema / worker / refreshHealth
    // 任一处挂住，都只放弃本次 tick，下一轮继续（文档写入幂等，未完成的工作项留在 outbox）。
    let worked = false
    const outcome = await this.withTickTimeout('tick', async () => {
      if (this.activeIndex) {
        await this.runPhase('ensureIndexSchema', () => this.ensureIndexSchema())
        if (this.worker)
          await this.runPhase('worker', async () => {
            worked = (await this.worker?.processOnce()) ? true : false
          })
      }
      await this.runPhase('refreshHealth', () => this.refreshHealth())
      return true
    })
    if (outcome === TICK_TIMEOUT) return false
    return worked
  }

  /** 记录当前阶段名与进入该阶段的调用栈，超时日志里能看出挂在哪一步。 */
  private async runPhase(phase: string, run: () => Promise<void>): Promise<void> {
    this.tickPhase = phase
    this.tickPhaseStartedAt = this.now()
    this.tickPhaseStack = new Error('tick phase entered').stack
    await run()
  }

  /**
   * 给一段 tick 工作加超时看门狗。
   *
   * 没有它时，任意一处 DB/网络请求挂住都会让 `this.running` 永不释放，后续 tick 全部
   * 被跳过——outbox 从此不再消费（且不留下 attempts），只能重启进程恢复。
   * 超时只放弃这一段工作：写入是幂等的，未完成的工作项留在 outbox 下一轮重试。
   */
  private async withTickTimeout<T>(
    phase: string,
    run: () => Promise<T>,
  ): Promise<T | typeof TICK_TIMEOUT> {
    const timeoutMs = this.options.tickTimeoutMs ?? DEFAULT_TICK_TIMEOUT_MS
    this.tickPhase = phase
    this.tickPhaseStartedAt = this.now()
    this.tickPhaseStack = new Error('tick phase entered').stack
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof TICK_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(TICK_TIMEOUT), timeoutMs)
      timer.unref?.()
    })
    try {
      const outcome = await Promise.race([run(), timeout])
      if (outcome === TICK_TIMEOUT)
        console.error('[search] tick timed out', {
          // 用实际阶段（runPhase 会覆盖成 ensureIndexSchema/worker/refreshHealth），
          // 而不是外层固定的 'tick'，否则看不出挂在哪一步。
          phase: this.tickPhase,
          timeoutMs,
          elapsedMs: this.now() - (this.tickPhaseStartedAt ?? this.now()),
          stack: this.tickPhaseStack,
        })
      return outcome
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  health() {
    return this.healthSnapshot
  }

  private tick(): void {
    if (this.running || !this.client || !this.started) return
    this.running = this.processOnce()
      .then((worked) => {
        this.idleTicks = worked ? 0 : this.idleTicks + 1
      })
      .catch((error: unknown) => {
        // 先落日志，再做降级刷新：refreshHealth 自己也要查库，数据库挂掉时它同样会失败。
        // 这层失败必须就地兜住——「错误处理里再抛一次」就是未处理的 rejection。
        this.idleTicks += 1
        logCatch('search.tick', error)
        return this.refreshHealth('unavailable').catch((healthError: unknown) => {
          logCatch('search.health', healthError)
        })
      })
      .finally(() => {
        this.running = null
        // I1：无论成功/异常/超时，都在 finally 里续排；只有 stop()/未配置时不排。
        const kicked = this.kicked
        this.kicked = false
        this.schedule(kicked ? 0 : this.idleIntervalMs())
      })
  }

  private async refreshHealth(forcedState?: SearchState): Promise<void> {
    const outbox = await this.outboxStatus()
    const latest = await this.latestRebuild()
    const rebuilding = latest?.status === 'queued' || latest?.status === 'running'
    const rebuildFailed = latest?.status === 'failed'
    this.healthSnapshot = {
      state:
        forcedState ??
        (this.activeIndex
          ? rebuilding
            ? 'rebuilding'
            : this.schemaError ||
                rebuildFailed ||
                outbox.failedDocuments ||
                this.isDelayed(outbox.oldestPendingAt)
              ? 'degraded'
              : 'normal'
          : 'unavailable'),
      pendingDocuments: outbox.pendingDocuments,
      oldestPendingAt: outbox.oldestPendingAt,
    }
  }

  private async outboxStatus(): Promise<SearchStatus['outbox']> {
    const [summary] = await this.db
      .select({
        pendingDocuments: sql<number>`count(DISTINCT (${searchOutbox.kind}, ${searchOutbox.sourceId}))::integer`,
        oldestPendingAt: min(searchOutbox.createdAt),
      })
      .from(searchOutbox)
    const [failed] = await this.db
      .select({ count: count() })
      .from(searchOutbox)
      .where(gt(searchOutbox.attempts, 0))
    const [lastFailure] = await this.db
      .select({ lastError: searchOutbox.lastError })
      .from(searchOutbox)
      .where(gt(searchOutbox.attempts, 0))
      .orderBy(desc(searchOutbox.id))
      .limit(1)
    return {
      pendingDocuments: summary?.pendingDocuments ?? 0,
      oldestPendingAt: summary?.oldestPendingAt ?? null,
      failedDocuments: failed?.count ?? 0,
      lastError: lastFailure?.lastError ?? null,
    }
  }

  /** bulk 重建的实时进度：读一次 Meilisearch；失败或不可用时按"无进度"处理，不影响状态读取。 */
  private async readRebuildProgress(
    rebuild: typeof searchRebuilds.$inferSelect | null,
  ): Promise<MeilisearchBulkProgress | null> {
    if (!this.client || rebuild?.status !== 'running' || rebuild.phase !== 'bulk') {
      this.lastBulkProgress = null
      return null
    }
    const buildIndex = buildIndexName(rebuild.indexName, rebuild.id)
    let current: MeilisearchBulkProgress | null
    try {
      current = await this.client.bulkProgress(buildIndex)
    } catch {
      return null
    }
    if (!current) return null
    // enqueue 阶段分母还会增长，进度可能瞬时回落；同一次重建只增不减，避免用户看到倒退。
    const previous = this.lastBulkProgress
    if (
      previous &&
      previous.rebuildId === rebuild.id &&
      current.percentage < previous.value.percentage
    ) {
      return previous.value
    }
    this.lastBulkProgress = { rebuildId: rebuild.id, value: current }
    return current
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private isDelayed(oldestPendingAt: number | null): boolean {
    return (
      oldestPendingAt !== null &&
      this.now() - oldestPendingAt > Math.max(30_000, this.options.syncIntervalMs * 20)
    )
  }
}

function isUniqueViolation(error: unknown): boolean {
  let current = error
  while (current && typeof current === 'object') {
    if ('code' in current && current.code === '23505') return true
    current = 'cause' in current ? current.cause : null
  }
  return false
}

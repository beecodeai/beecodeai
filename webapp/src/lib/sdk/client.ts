/**
 * SdkClient — 主 SDK 客户端（wire protocol v4.2）
 *
 * 组合 HTTP RPC 模块 + WebSocket 流推送。
 * v4.2: 删除 query 模块，统一使用 session 模块。
 */

import type { ConnectionStatus, GlobalStreamEvent } from '../schemas/index.js'
import type { SdkError } from './errors.js'
import { HttpClient } from './http-transport.js'
import type { Logger } from './logger.js'
import { ConsoleLogger } from './logger.js'
import { AgentModule } from './modules/agent.js'
import { AntigravityModule } from './modules/antigravity.js'
import { AttachmentModule } from './modules/attachment.js'
import { AuditModule } from './modules/audit.js'
import { AuthModule } from './modules/auth.js'
import { CodeBuddyModule } from './modules/codebuddy.js'
import { CommentModule } from './modules/comment.js'
import { ComputerModule } from './modules/computer.js'
import { CredentialModule } from './modules/credential.js'
import { FileModule } from './modules/file.js'
import { GiteaModule } from './modules/gitea.js'
import { MemoryModule } from './modules/memory.js'
import { ModelPerformanceModule } from './modules/model-performance.js'
import { ProgramTokenModule } from './modules/program-token.js'
import { ModelProviderModule } from './modules/provider.js'
import { PullRequestModule } from './modules/pull-request.js'
import { RepoModule } from './modules/repo.js'
import { RuntimeModule } from './modules/runtime.js'
import { SearchModule } from './modules/search.js'
import { ServerModule } from './modules/server.js'
import { SessionModule } from './modules/session.js'
import { TaskModule } from './modules/task.js'
import { TeamModule } from './modules/team.js'
import { UsageModule } from './modules/usage.js'
import { UsageStatsModule } from './modules/usage-stats.js'
import { UserModule } from './modules/user.js'
import { WorkfileModule } from './modules/workfile.js'
import type { ReconnectReason } from './ws-transport.js'
import { WsTransport } from './ws-transport.js'

// ─── Config ────────────────────────────────────────────────────────────

export interface SdkClientConfig {
  url: string
  credentialProvider?: () => Promise<string | null>
  onHumanSessionInvalid?: (error: SdkError, credential: string) => void
  onReadOnlyAccount?: (error: SdkError) => void
  onWsHandshakeRejected?: () => void
  logger?: Logger
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number }
  connectTimeoutMs?: number
  attemptTimeoutMs?: number
  requestTimeoutMs?: number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

// ─── URL helpers ───────────────────────────────────────────────────────

function wsToHttp(url: string): string {
  if (url.startsWith('ws://')) return url.replace('ws://', 'http://')
  if (url.startsWith('wss://')) return url.replace('wss://', 'https://')
  return url
}

function httpToWs(url: string): string {
  if (url.startsWith('http://')) return url.replace('http://', 'ws://')
  if (url.startsWith('https://')) return url.replace('https://', 'wss://')
  return url
}

// ─── SdkClient ─────────────────────────────────────────────────────────

export class SdkClient {
  readonly #logger: Logger
  readonly #ws: WsTransport

  readonly server: ServerModule
  readonly usageStats: UsageStatsModule
  readonly auth: AuthModule
  readonly user: UserModule
  readonly file: FileModule
  readonly computer: ComputerModule
  readonly codebuddy: CodeBuddyModule
  readonly antigravity: AntigravityModule
  readonly agent: AgentModule
  readonly attachment: AttachmentModule
  readonly modelProvider: ModelProviderModule
  readonly modelPerformance: ModelPerformanceModule
  readonly runtime: RuntimeModule
  readonly session: SessionModule
  readonly repo: RepoModule
  readonly task: TaskModule
  readonly comment: CommentModule
  readonly team: TeamModule
  readonly credential: CredentialModule
  readonly programToken: ProgramTokenModule
  readonly pullRequest: PullRequestModule
  readonly usage: UsageModule
  readonly memory: MemoryModule
  readonly workfile: WorkfileModule
  readonly search: SearchModule
  readonly gitea: GiteaModule
  readonly audit: AuditModule

  constructor(config: SdkClientConfig) {
    this.#logger = config.logger ?? new ConsoleLogger()

    const baseUrl = wsToHttp(config.url)
    const http = new HttpClient({
      baseUrl,
      logger: this.#logger,
      timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      credentialProvider: config.credentialProvider,
      onHumanSessionInvalid: config.onHumanSessionInvalid,
      onReadOnlyAccount: config.onReadOnlyAccount,
    })

    const wsUrl = config.url.startsWith('http') ? httpToWs(config.url) : config.url
    this.#ws = new WsTransport({
      url: `${wsUrl}/api/ws/stream`,
      logger: this.#logger,
      reconnect: config.reconnect,
      heartbeat: config.heartbeat,
      connectTimeoutMs: config.connectTimeoutMs,
      attemptTimeoutMs: config.attemptTimeoutMs,
      credentialProvider: config.credentialProvider,
      onHandshakeRejected: config.onWsHandshakeRejected,
    })

    this.server = new ServerModule(http)
    this.usageStats = new UsageStatsModule(http)
    this.auth = new AuthModule(http)
    this.user = new UserModule(http)
    this.file = new FileModule(http)
    this.computer = new ComputerModule(http)
    this.codebuddy = new CodeBuddyModule(http)
    this.antigravity = new AntigravityModule(http)
    this.agent = new AgentModule(http)
    this.attachment = new AttachmentModule(http)
    this.modelProvider = new ModelProviderModule(http)
    this.modelPerformance = new ModelPerformanceModule(http)
    this.runtime = new RuntimeModule()
    this.session = new SessionModule(http)
    this.repo = new RepoModule(http)
    this.task = new TaskModule(http)
    this.comment = new CommentModule(http)
    this.team = new TeamModule(http)
    this.credential = new CredentialModule(http)
    this.programToken = new ProgramTokenModule(http)
    this.pullRequest = new PullRequestModule(http)
    this.usage = new UsageModule(http)
    this.memory = new MemoryModule(http)
    this.workfile = new WorkfileModule(http)
    this.search = new SearchModule(http)
    this.gitea = new GiteaModule(http)
    this.audit = new AuditModule(http)
  }

  // ─── 连接管理 ──────────────────────────────────────────────────────

  get status(): ConnectionStatus {
    return this.#ws.status
  }

  async connect(): Promise<void> {
    await this.#ws.connect()
  }

  async close(): Promise<void> {
    await this.#ws.disconnect()
  }

  async reconnectNow(reason: ReconnectReason): Promise<void> {
    await this.#ws.reconnectNow(reason)
  }

  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    return this.#ws.onStatus(cb)
  }

  /**
   * 注册 SDK session-event 回调（per-session SDK 消息流）。
   *
   * 仪表盘模式：全局注册一次，所有 session 的消息都走同一回调。
   * 与 subscribeSession generator 不同，本方法不消费消息，仅注册监听。
   */
  onEvent(cb: (event: import('../schemas/index.js').StreamEvent) => void): () => void {
    return this.#ws.onEvent(cb)
  }

  /**
   * 注册全局通知事件回调（v4.3 三类事件模型）。
   *
   * Server 通过 global-event 帧广播给所有 WS 连接，无需订阅。
   * 事件只携带对象 ID，客户端收到后重新读取权威数据。
   */
  onGlobalEvent(cb: (event: GlobalStreamEvent) => void): () => void {
    return this.#ws.onGlobalEvent(cb)
  }

  /**
   * 取消订阅 session 的 SDK 消息流（WS unsubscribe RPC）。
   *
   * 用于离开 Session 页面时停止 Server relay，节省带宽。
   * 不会清理 messages[sid] 历史（详情页仍可访问）。
   */
  unsubscribeSession(sessionId: number): Promise<void> {
    return this.#ws.unsubscribe(sessionId)
  }

  // ─── WebSocket 订阅 ────────────────────────────────────────────────

  /**
   * 订阅 session 的 SDK 消息流（WS subscribe RPC）。
   *
   * 只发送 subscribe RPC，不创建 Generator。
   * 事件通过全局 onEvent 回调分发（session-events.ts）。
   * 新协议：传 `lastSeq` 增量起点（默认 0），Server 从目标 Daemon relay `seq > lastSeq` 的消息并衔接 live。
   */
  async subscribeSession(
    sessionId: number,
    options?: { lastSeq?: number },
  ): Promise<import('./ws-transport.js').SubscribeResult> {
    return this.#ws.subscribe(sessionId, options?.lastSeq)
  }
}

export function createClient(config: SdkClientConfig): SdkClient {
  return new SdkClient(config)
}

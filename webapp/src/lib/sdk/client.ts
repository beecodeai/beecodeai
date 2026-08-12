/**
 * SdkClient — 主 SDK 客户端（wire protocol v4.2）
 *
 * 组合 HTTP RPC 模块 + WebSocket 流推送。
 * v4.2: 删除 query 模块，统一使用 session 模块。
 */

import type { ConnectionStatus, GlobalStreamEvent } from '../schemas/index.js'
import { HttpClient } from './http-transport.js'
import type { Logger } from './logger.js'
import { ConsoleLogger } from './logger.js'
import { AgentModule } from './modules/agent.js'
import { CollectionModule } from './modules/collection.js'
import { CommentModule } from './modules/comment.js'
import { ComputerModule } from './modules/computer.js'
import { CredentialModule } from './modules/credential.js'
import { MemoryModule } from './modules/memory.js'
import { ModelProviderModule } from './modules/provider.js'
import { PullRequestModule } from './modules/pull-request.js'
import { RepoModule } from './modules/repo.js'
import { RuntimeModule } from './modules/runtime.js'
import { ServerModule } from './modules/server.js'
import { SessionModule } from './modules/session.js'
import { TaskModule } from './modules/task.js'
import { UploadModule } from './modules/upload.js'
import { UsageModule } from './modules/usage.js'
import type { ReconnectReason } from './ws-transport.js'
import { WsTransport } from './ws-transport.js'

// ─── Config ────────────────────────────────────────────────────────────

export interface SdkClientConfig {
  url: string
  logger?: Logger
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number }
  connectTimeoutMs?: number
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
  readonly computer: ComputerModule
  readonly agent: AgentModule
  readonly modelProvider: ModelProviderModule
  readonly runtime: RuntimeModule
  readonly session: SessionModule
  readonly repo: RepoModule
  readonly task: TaskModule
  readonly comment: CommentModule
  readonly collection: CollectionModule
  readonly upload: UploadModule
  readonly credential: CredentialModule
  readonly pullRequest: PullRequestModule
  readonly usage: UsageModule
  readonly memory: MemoryModule

  constructor(config: SdkClientConfig) {
    this.#logger = config.logger ?? new ConsoleLogger()

    const baseUrl = wsToHttp(config.url)
    const http = new HttpClient({
      baseUrl,
      logger: this.#logger,
      timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    })

    const wsUrl = config.url.startsWith('http') ? httpToWs(config.url) : config.url
    this.#ws = new WsTransport({
      url: `${wsUrl}/api/ws/stream`,
      logger: this.#logger,
      reconnect: config.reconnect,
      heartbeat: config.heartbeat,
      connectTimeoutMs: config.connectTimeoutMs,
    })

    this.server = new ServerModule(http)
    this.computer = new ComputerModule(http)
    this.agent = new AgentModule(http)
    this.modelProvider = new ModelProviderModule(http)
    this.runtime = new RuntimeModule(http)
    this.session = new SessionModule(http)
    this.repo = new RepoModule(http)
    this.task = new TaskModule(http)
    this.comment = new CommentModule(http)
    this.collection = new CollectionModule(http)
    this.upload = new UploadModule(http)
    this.credential = new CredentialModule(http)
    this.pullRequest = new PullRequestModule(http)
    this.usage = new UsageModule(http)
    this.memory = new MemoryModule(http)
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

  onTaskEvent(cb: (event: Record<string, unknown>) => void): () => void {
    return this.#ws.onTaskEvent(cb)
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
   * Daemon 通过 global-event 帧广播给所有 WS 连接，无需订阅。
   * 事件类型：task.created / session.created / session.updated。
   */
  onGlobalEvent(cb: (event: GlobalStreamEvent) => void): () => void {
    return this.#ws.onGlobalEvent(cb)
  }

  /**
   * 取消订阅 session 的 SDK 消息流（WS unsubscribe RPC）。
   *
   * 用于 session.updated 终态时停止 daemon 推送，节省带宽。
   * 不会清理 messages[sid] 历史（详情页仍可访问）。
   */
  unsubscribeSession(sessionId: string): Promise<void> {
    return this.#ws.unsubscribe(sessionId)
  }

  // ─── WebSocket 订阅 ────────────────────────────────────────────────

  /**
   * 订阅 session 的 SDK 消息流（WS subscribe RPC）。
   *
   * 只发送 subscribe RPC，不创建 Generator。
   * 事件通过全局 onEvent 回调分发（session-events.ts）。
   * 新协议：传 `lastSeq` 增量起点（默认 0），daemon 从 store replay `seq > lastSeq` 的 normalized 行。
   */
  async subscribeSession(
    sessionId: string,
    options?: { lastSeq?: number },
  ): Promise<import('./ws-transport.js').SubscribeResult> {
    return this.#ws.subscribe(sessionId, options?.lastSeq)
  }

  /**
   * 订阅指定 task 的 TaskEvent 流（v4.3 per-task 推送）。
   *
   * daemon 会重放 id > lastEventId 的事件，并推送实时事件。
   * 事件通过 onTaskEvent 回调分发（不需要 generator，因为 task-events.ts
   * 内部已注册监听器，会自动 dispatch 到 taskStore）。
   *
   * 返回 firstAvailableEventId（服务端历史事件起点）。
   */
  async subscribeTask(
    taskId: string,
    options?: { lastEventId?: number },
  ): Promise<{ firstAvailableEventId: number }> {
    return this.#ws.subscribeTask(taskId, options?.lastEventId)
  }

  /** 取消订阅 task 的事件流（v4.3 per-task 推送）。 */
  async unsubscribeTask(taskId: string): Promise<void> {
    return this.#ws.unsubscribeTask(taskId)
  }
}

export function createClient(config: SdkClientConfig): SdkClient {
  return new SdkClient(config)
}

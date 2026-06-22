/**
 * SdkClientImpl — daemon-sdk 高层客户端（v4 协议）
 *
 * 组合 HttpWireClient，提供消费者面向的高层 API。
 * Agent/Project CRUD 通过 wire 协议的 `module/action` RPC 路径调用。
 */

import type {
  AgentResponse,
  ConnectionStatus,
  CreateAgentParams,
  CreateProjectParams,
  ForkSessionResult,
  Options,
  ProjectResponse,
  SDKSessionInfo,
  SDKUserMessage,
  SessionMessage,
  StatusResponse,
  UpdateAgentParams,
  UpdateProjectParams,
  WireForkSessionOptions,
  WireListSessionsOptions,
  WireListSubagentsOptions,
  WireSessionInfoOptions,
  WireSessionMessagesOptions,
  WireSessionMutationOptions,
  WireSubagentMessagesOptions,
} from '../schemas/index'
import { HttpClient, HttpTransportError } from './http-transport'
import type { Logger } from './logger'
import { ConsoleLogger } from './logger'
import { SdkQuery } from './sdk-query'
import { HttpWireClient } from './wire-client'
import { WsTransport } from './ws-transport'

export interface SdkClientConfig {
  url: string
  logger?: Logger
  reconnect?: { enabled?: boolean; baseDelayMs?: number; maxDelayMs?: number }
  heartbeat?: { intervalMs?: number }
  requestTimeoutMs?: number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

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

export class SdkClientImpl {
  private readonly wireClient: HttpWireClient
  private readonly httpClient: HttpClient
  private readonly logger: Logger

  constructor(config: SdkClientConfig) {
    this.logger = config.logger ?? new ConsoleLogger()

    const baseUrl = wsToHttp(config.url)
    const httpClient = new HttpClient({
      baseUrl,
      logger: this.logger,
      timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    })
    this.httpClient = httpClient

    const wsUrl = config.url.startsWith('http') ? httpToWs(config.url) : config.url
    const wsTransport = new WsTransport({
      url: `${wsUrl}/ws/stream`,
      logger: this.logger,
      reconnect: config.reconnect,
      heartbeat: config.heartbeat,
    })

    this.wireClient = new HttpWireClient(httpClient, wsTransport)
  }

  // ─── 连接管理 ─────────────────────────────────

  get status(): ConnectionStatus {
    return this.wireClient.getStatus()
  }

  async connect(): Promise<void> {
    await this.wireClient.connect()
  }

  async close(): Promise<void> {
    await this.wireClient.close()
  }

  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    return this.wireClient.onStatus(cb)
  }

  // ─── Session 方法 ──────────────────────────────────────────────────

  /**
   * 打开一个长生命周期 Session。立即返回 SdkQuery；
   * 底层 session/open 的 HTTP 响应到达后 init（订阅 WS）。
   * 实际推送 prompt 通过 SdkQuery.sendPrompt 或 client.sendPrompt 触发。
   */
  openSession(params?: { session_id?: string; options?: Options }): SdkQuery {
    const sdkQuery = new SdkQuery(this.wireClient)

    this.wireClient
      .sessionOpen({
        session_id: params?.session_id,
        options: params?.options,
      })
      .then(({ session_id }) => {
        this.logger.info('Session opened', { session_id })
        sdkQuery.init(session_id)
      })
      .catch((err: Error) => {
        this.logger.error('Session open failed', { error: err.message })
        sdkQuery.initError(`Session failed: ${err.message}`)
      })

    return sdkQuery
  }

  /** 在已开 session 上推一条 prompt 触发一轮 turn。 */
  async sendPrompt(sessionId: string, prompt: string | SDKUserMessage): Promise<void> {
    await this.wireClient.sessionSendPrompt({ session_id: sessionId, prompt })
  }

  // ─── Session CRUD ──────────────────────────────────────────────────

  async listSessions(options?: WireListSessionsOptions): Promise<SDKSessionInfo[]> {
    return this.wireClient.listSessions(options)
  }

  async getSessionInfo(
    sessionId: string,
    options?: WireSessionInfoOptions,
  ): Promise<SDKSessionInfo | undefined> {
    return this.wireClient.getSessionInfo(sessionId, options)
  }

  async getSessionMessages(
    sessionId: string,
    options?: WireSessionMessagesOptions,
  ): Promise<SessionMessage[]> {
    return this.wireClient.getSessionMessages(sessionId, options)
  }

  async renameSession(
    sessionId: string,
    title: string,
    options?: WireSessionMutationOptions,
  ): Promise<void> {
    return this.wireClient.renameSession(sessionId, title, options)
  }

  async deleteSession(sessionId: string, options?: WireSessionMutationOptions): Promise<void> {
    return this.wireClient.deleteSession(sessionId, options)
  }

  async forkSession(
    sessionId: string,
    options?: WireForkSessionOptions,
  ): Promise<ForkSessionResult> {
    return this.wireClient.forkSession(sessionId, options)
  }

  async tagSession(
    sessionId: string,
    tag: string | null,
    options?: WireSessionMutationOptions,
  ): Promise<void> {
    return this.wireClient.tagSession(sessionId, tag, options)
  }

  async listSubagents(sessionId: string, options?: WireListSubagentsOptions): Promise<string[]> {
    return this.wireClient.listSubagents(sessionId, options)
  }

  async getSubagentMessages(
    sessionId: string,
    agentId: string,
    options?: WireSubagentMessagesOptions,
  ): Promise<SessionMessage[]> {
    return this.wireClient.getSubagentMessages(sessionId, agentId, options)
  }

  // ─── Daemon 扩展 ──────────────────────────────────────────────────

  async getProvidersConfig(): Promise<{
    providers: Record<string, { env: Record<string, string> }>
    currentProvider: string | null
    settingsEnv: Record<string, string>
  }> {
    return this.wireClient.getProvidersConfig()
  }

  // ─── Status ─────────────────────────────────────────────────────────

  async getStatus(): Promise<StatusResponse> {
    return this.httpClient.get<StatusResponse>('/api/status')
  }

  // ─── Agent CRUD ─────────────────────────────────────────────────────

  async listAgents(): Promise<AgentResponse[]> {
    return this.httpClient.post<AgentResponse[]>('agent/list', {})
  }

  async getAgent(id: string): Promise<AgentResponse | undefined> {
    try {
      return await this.httpClient.post<AgentResponse>('agent/get', { id })
    } catch (err) {
      if (err instanceof HttpTransportError && err.code === 'AgentNotFound') {
        return undefined
      }
      throw err
    }
  }

  async createAgent(params: CreateAgentParams): Promise<AgentResponse> {
    return this.httpClient.post<AgentResponse>('agent/create', params)
  }

  async updateAgent(id: string, params: UpdateAgentParams): Promise<AgentResponse> {
    return this.httpClient.post<AgentResponse>('agent/update', { id, ...params })
  }

  async deleteAgent(id: string): Promise<void> {
    await this.httpClient.post('agent/delete', { id })
  }

  // ─── Project CRUD ───────────────────────────────────────────────────

  async listProjects(): Promise<ProjectResponse[]> {
    return this.httpClient.post<ProjectResponse[]>('project/list', {})
  }

  async getProject(id: string): Promise<ProjectResponse | undefined> {
    try {
      return await this.httpClient.post<ProjectResponse>('project/get', { id })
    } catch (err) {
      if (err instanceof HttpTransportError && err.code === 'ProjectNotFound') {
        return undefined
      }
      throw err
    }
  }

  async createProject(params: CreateProjectParams): Promise<ProjectResponse> {
    return this.httpClient.post<ProjectResponse>('project/create', params)
  }

  async updateProject(id: string, params: UpdateProjectParams): Promise<ProjectResponse> {
    return this.httpClient.post<ProjectResponse>('project/update', { id, ...params })
  }

  async deleteProject(id: string): Promise<void> {
    await this.httpClient.post('project/delete', { id })
  }
}

export function createClient(config: SdkClientConfig): SdkClientImpl {
  return new SdkClientImpl(config)
}

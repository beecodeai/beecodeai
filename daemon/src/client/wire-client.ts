/**
 * HttpWireClient — wire 协议 v4.2 的 HTTP+WS 客户端实现
 *
 * HTTP POST 用于 RPC 调用（method 为两段式路径），WebSocket 用于流式事件推送 + WS RPC。
 *
 * v4.2：WS 控制帧 RPC 化（subscribe/unsubscribe 返回 Promise，由 requestId 匹配应答）。
 * 删除 onSubscribed 回调（subscribe Promise 自身已带 firstAvailableSeq/status）。
 */

import type {
  ConnectionStatus,
  ForkSessionResult,
  Options,
  SDKSessionInfo,
  SDKUserMessage,
  SessionMessage,
  StreamEvent,
  WireForkSessionOptions,
  WireListSessionsOptions,
  WireListSubagentsOptions,
  WireSessionInfoOptions,
  WireSessionMessagesOptions,
  WireSessionMutationOptions,
  WireSubagentMessagesOptions,
} from '../schemas/index'
import type { HttpClient } from './http-transport'
import type { SubscribeResult, WsTransport } from './ws-transport'

export class HttpWireClient {
  private readonly http: HttpClient
  private readonly ws: WsTransport

  constructor(http: HttpClient, ws: WsTransport) {
    this.http = http
    this.ws = ws
  }

  // ─── 连接管理 ──────────────────────────────────────────────────────

  async connect(): Promise<void> {
    await this.ws.connect()
  }

  async close(): Promise<void> {
    await this.ws.disconnect()
  }

  getStatus(): ConnectionStatus {
    return this.ws.status
  }

  onStatus(cb: (status: ConnectionStatus) => void): () => void {
    return this.ws.onStatus(cb)
  }

  // ─── 核心 RPC（v4.2） ──────────────────────────────────────────────

  async sessionOpen(params: {
    session_id?: string
    options?: Options
  }): Promise<{ session_id: string }> {
    const body: Record<string, unknown> = {}
    if (params.session_id !== undefined) body.session_id = params.session_id
    if (params.options !== undefined) body.options = params.options
    return this.http.post<{ session_id: string }>('session/open', body)
  }

  async sessionSendPrompt(params: {
    session_id: string
    prompt: string | SDKUserMessage
  }): Promise<{ accepted: true }> {
    return this.http.post<{ accepted: true }>('session/sendPrompt', {
      session_id: params.session_id,
      prompt: params.prompt,
    })
  }

  // ─── 流式传输 ──────────────────────────────────────────────────────

  subscribe(sessionId: string, lastSeq?: number, lastUUID?: string): Promise<SubscribeResult> {
    return this.ws.subscribe(sessionId, lastSeq, lastUUID)
  }

  unsubscribe(sessionId: string): Promise<void> {
    return this.ws.unsubscribe(sessionId)
  }

  onEvent(cb: (event: StreamEvent) => void): () => void {
    return this.ws.onEvent(cb)
  }

  // ─── Session CRUD ──────────────────────────────────────────────────

  async listSessions(options?: WireListSessionsOptions): Promise<SDKSessionInfo[]> {
    return this.http.post<SDKSessionInfo[]>('session/list', options ?? {})
  }

  async getSessionInfo(
    sessionId: string,
    options?: WireSessionInfoOptions,
  ): Promise<SDKSessionInfo | undefined> {
    const result = await this.http.post<SDKSessionInfo | null>('session/getInfo', {
      sessionId,
      ...options,
    })
    return result ?? undefined
  }

  async getSessionMessages(
    sessionId: string,
    options?: WireSessionMessagesOptions,
  ): Promise<SessionMessage[]> {
    const result = await this.http.post<{ messages: SessionMessage[] }>('session/getMessages', {
      sessionId,
      ...options,
    })
    return result.messages
  }

  async renameSession(
    sessionId: string,
    title: string,
    options?: WireSessionMutationOptions,
  ): Promise<void> {
    await this.http.post('session/rename', { sessionId, title, ...options })
  }

  async deleteSession(sessionId: string, options?: WireSessionMutationOptions): Promise<void> {
    await this.http.post('session/delete', { sessionId, ...options })
  }

  async forkSession(
    sessionId: string,
    options?: WireForkSessionOptions,
  ): Promise<ForkSessionResult> {
    return this.http.post<ForkSessionResult>('session/fork', {
      sessionId,
      ...options,
    })
  }

  async tagSession(
    sessionId: string,
    tag: string | null,
    options?: WireSessionMutationOptions,
  ): Promise<void> {
    await this.http.post('session/tag', { sessionId, tag, ...options })
  }

  async listSubagents(sessionId: string, options?: WireListSubagentsOptions): Promise<string[]> {
    return this.http.post<string[]>('subagent/list', { sessionId, ...options })
  }

  async getSubagentMessages(
    sessionId: string,
    agentId: string,
    options?: WireSubagentMessagesOptions,
  ): Promise<SessionMessage[]> {
    const result = await this.http.post<{ messages: SessionMessage[] }>('subagent/getMessages', {
      sessionId,
      agentId,
      ...options,
    })
    return result.messages
  }

  // ─── Session 控制 ────────────────────────────────────────────────────

  async sessionInterrupt(params: { session_id: string }): Promise<void> {
    await this.http.post('session/interrupt', params)
  }

  async sessionClose(params: { session_id: string }): Promise<void> {
    await this.http.post('session/close', params)
  }

  // ─── Daemon 扩展：Provider 配置 ──────────────────────────────────────

  async getProvidersConfig(): Promise<{
    providers: Record<string, { env: Record<string, string> }>
    currentProvider: string | null
    settingsEnv: Record<string, string>
  }> {
    return this.http.post('daemon/getProvidersConfig')
  }
}

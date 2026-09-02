/**
 * Agent 模块 — Agent 资源 CRUD + self-test
 *
 * POST /api/agent/{action}
 */

import type {
  AgentModelOptions,
  AgentResponse,
  CreateAgentParams,
  UpdateAgentParams,
} from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

export interface SelfTestResult {
  ok: boolean
  agentComment?: string
  error?: string
  durationMs: number
  /** taskId 在 comment 创建异常时可能缺失（前端按 Server 响应容错） */
  taskId?: number
  /** sessionId 在找不到活跃 session 时可能为 undefined */
  sessionId?: number
  commentObserved?: boolean
  turnCompleted?: boolean
  terminalClosed?: boolean
  statusAcked?: boolean
  relayDrained?: boolean
  daemonCleaned?: boolean
  hiddenRecordsDeleted?: boolean
}

// ---------------------------------------------------------------------------
// AgentModule
// ---------------------------------------------------------------------------

export class AgentModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<AgentResponse[]> {
    return this.#http
      .post('agent/list')
      .then((response) => (response as { items: AgentResponse[] }).items)
  }

  create(params: CreateAgentParams): Promise<AgentResponse> {
    return this.#http.post('agent/create', { ...params })
  }

  copy(params: {
    sourceAgentId: number
    name: string
    computerId: number
  }): Promise<AgentResponse> {
    return this.#http.post('agent/copy', {
      id: params.sourceAgentId,
      name: params.name,
      computerId: params.computerId,
    })
  }

  update(params: { id: number } & UpdateAgentParams): Promise<AgentResponse> {
    return this.#http.post('agent/update', { ...params })
  }

  delete(params: { id: number }): Promise<{ deleted: true }> {
    return this.#http.post('agent/delete', { ...params })
  }

  modelOptions(params: { computerId: number; runtimeType: string }): Promise<AgentModelOptions> {
    return this.#http.post('agent/modelOptions', { ...params })
  }

  /** 发送一条测试消息给 Agent，验证其能否正常工作 */
  selfTest(params: { id: number }): Promise<SelfTestResult> {
    return this.#http.post('agent/selfTest', { agentId: params.id }, 60_000)
  }
}

/**
 * Agent 模块 — Agent 资源 CRUD + self-test
 *
 * POST /api/agent/{action}
 */

import type { AgentResponse, CreateAgentParams, UpdateAgentParams } from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

export interface SelfTestResult {
  ok: boolean
  agent_comment?: string
  error?: string
  duration_ms: number
  /** taskId 在 comment 创建异常时可能缺失（前端按 Server 响应容错） */
  taskId?: string
  /** sessionId 在找不到活跃 session 时可能为 undefined */
  sessionId?: string
}

export interface MessageDeliveryTestResult {
  ok: boolean
  error?: string
  duration_ms: number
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

  copy(params: { source_agentId: string; id: string; computerId: string }): Promise<AgentResponse> {
    return this.#http.post('agent/copy', { ...params })
  }

  update(params: { id: string } & UpdateAgentParams): Promise<AgentResponse> {
    return this.#http.post('agent/update', { ...params })
  }

  delete(params: { id: string }): Promise<{ deleted: true }> {
    return this.#http.post('agent/delete', { ...params })
  }

  /** 发送一条测试消息给 Agent，验证其能否正常工作 */
  selfTest(params: { id: string }): Promise<SelfTestResult> {
    return this.#http.post('agent/selfTest', { agentId: params.id }, 60_000)
  }

  testMessageDelivery(params: { script: string }): Promise<MessageDeliveryTestResult> {
    return this.#http.post(
      'agent/testMessageDelivery',
      { message_delivery_script: params.script },
      35_000,
    )
  }
}

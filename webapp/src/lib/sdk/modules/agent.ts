/**
 * Agent 模块 — Agent 资源 CRUD + self-test
 *
 * POST /api/agent/{action}
 */

import type {
  AgentModelOptions,
  AgentOverviewResponse,
  AgentResponse,
  CreateAgentParams,
  UpdateAgentParams,
} from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

export interface SelfTestResult {
  ok: true
  agentComment: string
  durationMs: number
  taskId: number
  sessionId: number
  commentObserved: true
  turnCompleted: true
  terminalClosed: true
  statusAcked: true
  relayDrained: true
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
      .post('agent/list', {})
      .then((response) => (response as { items: AgentResponse[] }).items)
  }

  /** 列表页专用投影：Server 一次算好电脑/负责人/模型展示信息，不查设备。 */
  listOverview(): Promise<AgentOverviewResponse[]> {
    return this.#http
      .post('agent/list', { view: 'overview' })
      .then((response) => (response as { items: AgentOverviewResponse[] }).items)
  }

  create(params: CreateAgentParams): Promise<AgentResponse> {
    return this.#http.post('agent/create', { ...params })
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

  /**
   * 发送一条测试消息给 Agent，验证其能否正常工作。
   *
   * 客户端超时必须大于服务端 DEADLINE_MS（120s，见 server/src/agent-self-test.ts），
   * 留 30s 网络/上游代理余量；否则服务端还在跑、客户端先报超时，出现「自检报错但任务成功」。
   */
  selfTest(params: { id: number }): Promise<SelfTestResult> {
    return this.#http.post('agent/selfTest', { agentId: params.id }, 150_000)
  }
}

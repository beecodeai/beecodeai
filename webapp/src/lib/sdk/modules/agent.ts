/**
 * Agent 模块 — Agent 资源 CRUD
 *
 * POST /api/agent/{action}
 */

import type { AgentResponse, CreateAgentParams, UpdateAgentParams } from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

export class AgentModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<AgentResponse[]> {
    return this.#http.post('agent/list')
  }

  create(params: CreateAgentParams & { runtime_type?: string }): Promise<AgentResponse> {
    return this.#http.post('agent/create', { ...params })
  }

  update(params: { id: string } & UpdateAgentParams): Promise<AgentResponse> {
    return this.#http.post('agent/update', { ...params })
  }

  delete(params: { id: string }): Promise<{ deleted: true }> {
    return this.#http.post('agent/delete', { ...params })
  }
}

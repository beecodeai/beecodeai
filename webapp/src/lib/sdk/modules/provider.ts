/**
 * Model Provider 模块 — Provider 资源 CRUD
 *
 * POST /api/modelProvider/{action}
 */

import type {
  CreateProviderParams,
  DeleteProviderParams,
  ProviderResponse,
  UpdateProviderParams,
} from '../../schemas/provider-rest.js'

export interface ProviderSelfTestResult {
  protocol: 'anthropic' | 'openai'
  model: string | null
  status: 'success' | 'failed' | 'skipped'
  latency_ms: number
  reply?: string
  error?: { code: string; message: string; http_status?: number }
}

export interface ProviderSelfTestResponse {
  results: ProviderSelfTestResult[]
}

import type { HttpClient } from '../http-transport.js'

export class ModelProviderModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<ProviderResponse[]> {
    return this.#http
      .post('modelProvider/list')
      .then((response) => (response as { items: ProviderResponse[] }).items)
  }

  get(params: { id: string }): Promise<ProviderResponse> {
    return this.#http.post('modelProvider/get', { ...params })
  }

  create(params: CreateProviderParams): Promise<ProviderResponse> {
    return this.#http.post('modelProvider/create', { ...params })
  }

  update(params: UpdateProviderParams): Promise<ProviderResponse> {
    return this.#http.post('modelProvider/update', { ...params })
  }

  delete(params: DeleteProviderParams): Promise<{ deleted: true }> {
    return this.#http.post('modelProvider/delete', { ...params })
  }

  selfTest(params: {
    computerId: string
    env: Record<string, string>
  }): Promise<ProviderSelfTestResponse> {
    return this.#http.post('modelProvider/selfTest', { ...params }, 30_000)
  }
}

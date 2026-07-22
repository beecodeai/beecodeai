/**
 * Model Provider 模块 — Provider 资源 CRUD + sync
 *
 * POST /api/model-provider/{action}
 */

import type {
  CreateProviderParams,
  DeleteProviderParams,
  ProviderResponse,
  SyncProvidersResult,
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
    return this.#http.post('model-provider/list')
  }

  get(params: { id: string }): Promise<ProviderResponse> {
    return this.#http.post('model-provider/get', { ...params })
  }

  create(params: CreateProviderParams): Promise<ProviderResponse> {
    return this.#http.post('model-provider/create', { ...params })
  }

  update(params: UpdateProviderParams): Promise<ProviderResponse> {
    return this.#http.post('model-provider/update', { ...params })
  }

  delete(params: DeleteProviderParams): Promise<{ deleted: true }> {
    return this.#http.post('model-provider/delete', { ...params })
  }

  sync(): Promise<SyncProvidersResult> {
    return this.#http.post('model-provider/sync')
  }

  selfTest(params: { env: Record<string, string> }): Promise<ProviderSelfTestResponse> {
    return this.#http.post('model-provider/selfTest', { ...params }, 30_000)
  }
}

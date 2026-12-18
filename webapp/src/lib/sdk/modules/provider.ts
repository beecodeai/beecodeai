/**
 * Model Provider 模块 — Provider 资源 CRUD
 *
 * POST /api/modelProvider/{action}
 */

import type {
  CreateProviderParams,
  DeleteProviderParams,
  ProviderDetailResponse,
  ProviderResponse,
  ProviderRevealResponse,
  UpdateProviderParams,
} from '../../schemas/provider-api.js'

export interface ProviderSelfTestResult {
  modelApi: import('../../schemas/provider-api.js').ModelApi
  modelId: string
  status: 'success' | 'failed'
  latencyMs: number
  reply?: string
  error?: {
    code: string
    message: string
    httpStatus?: number
    rawResponse?: string
  }
}

/** apiKey 与 providerId 恰好提供一个：显式密钥，或用库存密钥（密钥不出服务端）。 */
export interface ProviderSelfTestParams {
  computerId: number
  apiKey?: string
  providerId?: number
  anthropicUrl: string | null
  openaiUrl: string | null
  geminiUrl?: string | null
  isSupportResponsesApi: boolean
  modelId: string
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

  get(params: { id: number }): Promise<ProviderDetailResponse> {
    return this.#http.post('modelProvider/get', { ...params })
  }

  /** 唯一明文入口：主动查看密钥时调用。 */
  reveal(params: { id: number }): Promise<ProviderRevealResponse> {
    return this.#http.post('modelProvider/reveal', { ...params })
  }

  create(params: CreateProviderParams): Promise<ProviderResponse> {
    return this.#http.post('modelProvider/create', { ...params })
  }

  update(params: UpdateProviderParams): Promise<ProviderDetailResponse> {
    return this.#http.post('modelProvider/update', { ...params })
  }

  delete(params: DeleteProviderParams): Promise<{ deleted: true }> {
    return this.#http.post('modelProvider/delete', { ...params })
  }

  selfTest(params: ProviderSelfTestParams): Promise<ProviderSelfTestResponse> {
    return this.#http.post('modelProvider/selfTest', { ...params }, 30_000)
  }
}

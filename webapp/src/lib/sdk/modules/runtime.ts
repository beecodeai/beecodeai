/**
 * Runtime 模块 — runtime/listModels
 *
 * POST /api/runtime/listModels
 */

import type { RuntimeListModelsResponse } from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

export class RuntimeModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  listModels(params: {
    computer_id: string
    runtime_type: string
  }): Promise<RuntimeListModelsResponse> {
    return this.#http.post('runtime/listModels', { ...params })
  }
}

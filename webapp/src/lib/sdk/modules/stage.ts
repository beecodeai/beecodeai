/**
 * Stage 模块 — Stage 资源 CRUD
 *
 * POST /api/stage/{action}
 */

import type {
  CreateStageParams,
  DeleteStageParams,
  StageResponse,
  UpdateStageParams,
} from '../../schemas/stage-rest.js'
import type { HttpClient } from '../http-transport.js'

export class StageModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<StageResponse[]> {
    return this.#http.post('stage/list')
  }

  get(params: { id: string }): Promise<StageResponse> {
    return this.#http.post('stage/get', { ...params })
  }

  create(params: CreateStageParams): Promise<StageResponse> {
    return this.#http.post('stage/create', { ...params })
  }

  update(params: { id: string } & UpdateStageParams): Promise<StageResponse> {
    return this.#http.post('stage/update', { ...params })
  }

  delete(params: DeleteStageParams): Promise<{ deleted: true }> {
    return this.#http.post('stage/delete', { ...params })
  }
}

/**
 * Data Source 模块 — Data Source 资源 CRUD
 *
 * POST /api/data-source/{action}
 */

import type { HttpClient } from '../http-transport.js'

export interface DataSourceResponse {
  id: string
  name: string
  description: string
  instructions: string
  env_text: string
  created_at: number
  updated_at: number
}

export interface CreateDataSourceParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

export interface UpdateDataSourceParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

export interface DeleteDataSourceParams {
  id: string
}

export class DataSourceModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<DataSourceResponse[]> {
    return this.#http.post('data-source/list')
  }

  get(params: { id: string }): Promise<DataSourceResponse> {
    return this.#http.post('data-source/get', { ...params })
  }

  create(params: CreateDataSourceParams): Promise<DataSourceResponse> {
    return this.#http.post('data-source/create', { ...params })
  }

  update(params: UpdateDataSourceParams): Promise<DataSourceResponse> {
    return this.#http.post('data-source/update', { ...params })
  }

  delete(params: DeleteDataSourceParams): Promise<{ deleted: true }> {
    return this.#http.post('data-source/delete', { ...params })
  }
}

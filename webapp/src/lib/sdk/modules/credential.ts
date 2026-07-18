/**
 * Credential 模块 — Credential 资源 CRUD
 *
 * POST /api/credential/{action}
 */

import type { HttpClient } from '../http-transport.js'

export interface CredentialResponse {
  id: string
  name: string
  description: string
  instructions: string
  env_text: string
  created_at: number
  updated_at: number
}

export interface CreateCredentialParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

export interface UpdateCredentialParams {
  id: string
  name?: string
  description?: string
  instructions?: string
  env_text?: string
}

export interface DeleteCredentialParams {
  id: string
}

export class CredentialModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<CredentialResponse[]> {
    return this.#http.post('credential/list')
  }

  get(params: { id: string }): Promise<CredentialResponse> {
    return this.#http.post('credential/get', { ...params })
  }

  create(params: CreateCredentialParams): Promise<CredentialResponse> {
    return this.#http.post('credential/create', { ...params })
  }

  update(params: UpdateCredentialParams): Promise<CredentialResponse> {
    return this.#http.post('credential/update', { ...params })
  }

  delete(params: DeleteCredentialParams): Promise<{ deleted: true }> {
    return this.#http.post('credential/delete', { ...params })
  }
}

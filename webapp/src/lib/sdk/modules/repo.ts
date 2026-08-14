/**
 * Repo 模块 — Repo 资源 CRUD
 *
 * POST /api/repo/{action}
 */

import type {
  CreateRepoParams,
  RepoListResponse,
  RepoResponse,
  UpdateRepoParams,
} from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

export class RepoModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<RepoListResponse[]> {
    return this.#http
      .post('repo/list')
      .then((response) => (response as { items: RepoListResponse[] }).items)
  }

  get(params: { id: string }): Promise<RepoResponse> {
    return this.#http.post('repo/get', { ...params })
  }

  create(params: CreateRepoParams): Promise<RepoResponse> {
    return this.#http.post('repo/create', { ...params })
  }

  update(params: UpdateRepoParams): Promise<RepoResponse> {
    return this.#http.post('repo/update', { ...params })
  }

  delete(params: { id: string }): Promise<{ ok: true }> {
    return this.#http.post('repo/delete', { ...params })
  }
}

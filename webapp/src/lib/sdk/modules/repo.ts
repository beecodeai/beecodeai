/**
 * Repo 模块 — Repo 资源 CRUD、全局置顶与凭证共享
 *
 * POST /api/repo/{action}
 */

import type {
  CreateRepoParams,
  RepoListResponse,
  RepoResponse,
  RepoUpdateResponse,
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

  get(params: { id: number }): Promise<RepoResponse> {
    return this.#http.post('repo/get', { ...params })
  }

  create(params: CreateRepoParams): Promise<RepoResponse> {
    return this.#http.post('repo/create', { ...params })
  }

  update(params: UpdateRepoParams): Promise<RepoUpdateResponse> {
    return this.#http.post('repo/update', { ...params })
  }

  delete(params: { id: number }): Promise<{ ok: true }> {
    return this.#http.post('repo/delete', { ...params })
  }

  setPinned(params: { id: number; pinned: boolean }): Promise<{
    id: number
    pinnedAt: number | null
  }> {
    return this.#http.post('repo/setPinned', { ...params })
  }

  setCredentialAutoMaterialize(params: {
    repoId: number
    credentialId: number
    enabled: boolean
  }): Promise<{ repoId: number; credentialId: number; enabled: boolean }> {
    return this.#http.post('repo/setCredentialAutoMaterialize', { ...params })
  }

  removeCredentialShare(params: {
    repoId: number
    credentialId: number
  }): Promise<{ repoId: number; credentialId: number; removed: boolean }> {
    return this.#http.post('repo/removeCredentialShare', { ...params })
  }
}

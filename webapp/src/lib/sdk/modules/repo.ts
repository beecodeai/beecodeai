/**
 * Repo 模块 — Repo 资源 CRUD 与全局置顶
 *
 * 凭证不归属代码库：任务授权走 task/authorizeCredential，凭证管理走 credential/*。
 *
 * POST /api/repo/{action}
 */

import type {
  CreateRepoParams,
  CreateRepoResult,
  ProvisionRepoParams,
  ProvisionRepoResult,
  RepoListResponse,
  RepoResponse,
  RepoUpdateResponse,
  SetRepoArchivedParams,
  SetRepoArchivedResult,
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

  create(params: CreateRepoParams): Promise<CreateRepoResult> {
    return this.#http.post('repo/create', { ...params })
  }

  update(params: UpdateRepoParams): Promise<RepoUpdateResponse> {
    return this.#http.post('repo/update', { ...params })
  }

  provision(params: ProvisionRepoParams): Promise<ProvisionRepoResult> {
    return this.#http.post('repo/provision', { ...params })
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

  setArchived(params: SetRepoArchivedParams): Promise<SetRepoArchivedResult> {
    return this.#http.post('repo/setArchived', { ...params })
  }
}

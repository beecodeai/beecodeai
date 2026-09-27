/**
 * Repo 模块 — Repo 资源 CRUD 与成员/Agent 归属
 *
 * POST /api/repo/{action}
 */

import type {
  CreateRepoParams,
  RepoListResponse,
  RepoMemberRole,
  RepoResponse,
  RepoVisibility,
  UpdateRepoParams,
} from '../../schemas/index.js'
import type { HttpClient } from '../http-transport.js'

export interface RepoMemberResult {
  repoId: number
  userId: number
  role: RepoMemberRole
}

export interface RepoAgentMutationResult {
  repoId: number
  agentId: number
}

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

  update(params: UpdateRepoParams): Promise<RepoResponse> {
    return this.#http.post('repo/update', { ...params })
  }

  delete(params: { id: number }): Promise<{ ok: true }> {
    return this.#http.post('repo/delete', { ...params })
  }

  addMember(params: {
    repoId: number
    userId: number
    role?: RepoMemberRole
  }): Promise<RepoMemberResult> {
    return this.#http.post<RepoMemberResult>('repo/addMember', { ...params })
  }

  removeMember(params: { repoId: number; userId: number }): Promise<{ removed: boolean }> {
    return this.#http.post<{ removed: boolean }>('repo/removeMember', { ...params })
  }

  addAgent(params: {
    repoId: number
    agentId: number
  }): Promise<RepoAgentMutationResult & { added: boolean }> {
    return this.#http.post<RepoAgentMutationResult & { added: boolean }>('repo/addAgent', {
      ...params,
    })
  }

  removeAgent(params: {
    repoId: number
    agentId: number
  }): Promise<RepoAgentMutationResult & { removed: boolean }> {
    return this.#http.post<RepoAgentMutationResult & { removed: boolean }>('repo/removeAgent', {
      ...params,
    })
  }

  setVisibility(params: { id: number; visibility: RepoVisibility }): Promise<RepoResponse> {
    return this.#http.post('repo/setVisibility', { ...params })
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

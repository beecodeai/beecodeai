/**
 * Credential 模块 — Credential 资源 CRUD
 *
 * POST /api/credential/{action}
 *
 * 安全契约：
 * - list / create / update 返回 CredentialSummary（不含 envText 与文件 content）
 * - get 返回 CredentialDetail（含 envText 与所有文件 content，编辑页使用）
 * - 写接口 files 只传 name/content/contentEncoding，不传 id/sizeBytes
 */

import type { HttpClient } from '../http-transport.js'

export interface CredentialFileMeta {
  id: number
  name: string
  contentEncoding: 'utf8' | 'base64'
  sizeBytes: number
  createdAt: number
  updatedAt: number
}

export interface CredentialFileDetail extends CredentialFileMeta {
  content: string
}

export interface CredentialSummary {
  id: number
  name: string
  description: string
  instructions: string
  envConfigured: boolean
  repoId: number | null
  autoMaterialize: boolean
  files: CredentialFileMeta[]
  createdAt: number
  updatedAt: number
}

export interface CredentialDetail {
  id: number
  name: string
  description: string
  instructions: string
  envText: string
  repoId: number | null
  autoMaterialize: boolean
  files: CredentialFileDetail[]
  createdAt: number
  updatedAt: number
}

export interface CredentialFileWrite {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
}

export interface CreateCredentialParams {
  name?: string
  description?: string
  instructions?: string
  envText?: string
  repoId?: number
  autoMaterialize?: boolean
  /** undefined=无文件，[]=空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
}

export interface UpdateCredentialParams {
  id: number
  name?: string
  description?: string
  instructions?: string
  envText?: string
  repoId?: number
  autoMaterialize?: boolean
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
}

export interface CopyCredentialParams {
  id: number
  repoId: number
  name: string
  autoMaterialize?: boolean
}

export interface DeleteCredentialParams {
  id: number
}

export class CredentialModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<CredentialSummary[]> {
    return this.#http
      .post('credential/list')
      .then((response) => (response as { items: CredentialSummary[] }).items)
  }

  get(params: { id: number }): Promise<CredentialDetail> {
    return this.#http.post('credential/get', { ...params })
  }

  create(params: CreateCredentialParams): Promise<CredentialSummary> {
    return this.#http.post('credential/create', { ...params })
  }

  update(params: UpdateCredentialParams): Promise<CredentialSummary> {
    return this.#http.post('credential/update', { ...params })
  }

  copy(params: CopyCredentialParams): Promise<CredentialSummary> {
    return this.#http.post('credential/copy', { ...params })
  }

  delete(params: DeleteCredentialParams): Promise<{ deleted: true }> {
    return this.#http.post('credential/delete', { ...params })
  }
}

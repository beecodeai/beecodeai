/**
 * Credential 模块 — Credential 资源 CRUD 与归属/共享
 *
 * POST /api/credential/{action}
 *
 * 安全契约：
 * - list / create / update 返回 CredentialSummary（不含 envText 与文件 content）
 * - get 返回 CredentialDetail（含 envText 与所有文件 content，编辑页使用）
 * - 写接口 files 只传 name/content/contentEncoding，不传 id/sizeBytes
 */

import type { HttpClient } from '../http-transport.js'

export type CredentialScope = 'personal' | 'repo'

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

export interface CredentialAccessRow {
  repoId: number
  repoName: string | null
  autoMaterialize: boolean
  isResponsible: boolean
}

export interface CredentialSummary {
  id: number
  name: string
  description: string
  instructions: string
  envConfigured: boolean
  repoId: number | null
  ownerRepoId: number | null
  ownerRepoName: string | null
  ownerUserId: number | null
  ownerName: string | null
  scope: CredentialScope
  autoMaterialize: boolean
  canManage: boolean
  frozen: boolean
  files: CredentialFileMeta[]
  createdAt: number
  updatedAt: number
}

export interface CredentialDetail extends CredentialSummary {
  envText: string
  files: CredentialFileDetail[]
  access: CredentialAccessRow[]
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
  /** 仅允许与当前归属相同；变更请用 changeOwner */
  repoId?: number | null
  autoMaterialize?: boolean
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
}

/** 编辑页「保存」：patch 语义，只有 id 必填，省略=不改。 */
export interface SaveCredentialParams {
  id: number
  name?: string
  description?: string
  instructions?: string
  envText?: string
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
  /** 省略=不改归属；null=个人；number=库内负责库 */
  ownerRepoId?: number | null
  /** 省略=不改共享；提供=最终共享集合（不含负责库） */
  accessRepoIds?: number[]
  /** 省略=不做乐观校验；提供则冲突返回 ObjectModified(409) */
  expectedUpdatedAt?: number
}

export class CredentialModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: { repoId?: number } = {}): Promise<CredentialSummary[]> {
    return this.#http
      .post('credential/list', { ...params })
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

  save(params: SaveCredentialParams): Promise<CredentialDetail> {
    return this.#http.post('credential/save', { ...params })
  }

  delete(params: { id: number }): Promise<{ deleted: true }> {
    return this.#http.post('credential/delete', { ...params })
  }
}

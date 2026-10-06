/**
 * Credential 模块 — Credential 资源 CRUD 与归属/共享
 *
 * POST /api/credential/{action}
 *
 * 安全契约：
 * - list / create / update / get / save 都只返回元数据（不含 envText 与文件 content）
 * - reveal 是唯一明文入口，返回 envText 与文件 content（编辑页主动查看时调用）
 * - 写接口 files 只传 name/content/contentEncoding，不传 id/sizeBytes
 * - 编辑时用 upsertFiles（有 id 改、无 id 按规范化名 upsert）+ removeFiles（按 id）做增量
 * - 编辑时 envText：省略=不改、null=清空、非空=覆盖、''=忽略（兼容旧端）
 */

import type { HttpClient } from '../http-transport.js'

export type CredentialScope = 'personal' | 'repo' | 'task'

export interface CredentialFileMeta {
  id: number
  name: string
  contentEncoding: 'utf8' | 'base64'
  sizeBytes: number
  createdAt: number
  updatedAt: number
}

/** reveal 返回的文件：含 id，供编辑按 id 增量提交。 */
export interface CredentialRevealFile {
  id: number
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
}

export interface CredentialReveal {
  id: number
  envText: string
  files: CredentialRevealFile[]
  updatedAt: number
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
  taskId: number | null
  taskTitle: string | null
  autoMaterialize: boolean
  canManage: boolean
  canDelete: boolean
  frozen: boolean
  files: CredentialFileMeta[]
  createdAt: number
  updatedAt: number
}

export interface CredentialDetail extends CredentialSummary {
  access: CredentialAccessRow[]
}

/** list({ repoId }) 的库维度结果：额外含 shared（是否从其它代码库共享进来）。 */
export interface RepoCredentialSummary extends CredentialSummary {
  shared: boolean
}

export interface CredentialFileWrite {
  name: string
  content: string
  contentEncoding: 'utf8' | 'base64'
}

/** 增量 upsert：有 id 改该文件；无 id 按规范化名 upsert（已有同名则更新那一行）。 */
export interface CredentialFileUpsert {
  id?: number
  name?: string
  content?: string
  contentEncoding?: 'utf8' | 'base64'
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
  /** 省略=不改；null=清空；非空=覆盖；''=忽略 */
  envText?: string | null
  /** 仅允许与当前归属相同；变更请用 save */
  repoId?: number | null
  autoMaterialize?: boolean
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
  /** 增量：有 id 改、无 id 按规范化名 upsert */
  upsertFiles?: CredentialFileUpsert[]
  /** 按 id 删除文件 */
  removeFiles?: Array<{ id: number }>
}

/** 编辑页「保存」：patch 语义，只有 id 必填，省略=不改。 */
export interface SaveCredentialParams {
  id: number
  name?: string
  description?: string
  instructions?: string
  /** 省略=不改；null=清空；非空=覆盖；''=忽略 */
  envText?: string | null
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
  /** 增量：有 id 改、无 id 按规范化名 upsert */
  upsertFiles?: CredentialFileUpsert[]
  /** 按 id 删除文件 */
  removeFiles?: Array<{ id: number }>
  /** 省略=不改归属；null=个人；number=库内负责库 */
  ownerRepoId?: number | null
  /** 省略=不改共享；提供=最终共享集合（不含负责库） */
  accessRepoIds?: number[]
  /** 省略=不做乐观校验；提供则冲突返回 ObjectModified(409) */
  expectedUpdatedAt?: number
}

export interface TemporaryCredentialResult {
  credentialId: number
  name: string
  sizeBytes: number
  createdAt: number
}

export class CredentialModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: { repoId: number }): Promise<RepoCredentialSummary[]>
  list(params?: { repoId?: number }): Promise<CredentialSummary[]>
  list(params: { repoId?: number } = {}): Promise<CredentialSummary[] | RepoCredentialSummary[]> {
    return this.#http
      .post('credential/list', { ...params })
      .then(
        (response) => (response as { items: CredentialSummary[] | RepoCredentialSummary[] }).items,
      )
  }

  get(params: { id: number }): Promise<CredentialDetail> {
    return this.#http.post('credential/get', { ...params })
  }

  /** 唯一明文入口：主动查看时调用。 */
  reveal(params: { id: number }): Promise<CredentialReveal> {
    return this.#http.post('credential/reveal', { ...params })
  }

  create(params: CreateCredentialParams): Promise<CredentialSummary> {
    return this.#http.post('credential/create', { ...params })
  }

  /** 上传任务作用域临时凭证：单文件，创建即绑定任务。 */
  createTemporary(params: {
    taskId: number
    name: string
    content: string
    contentEncoding: 'utf8' | 'base64'
  }): Promise<TemporaryCredentialResult> {
    return this.#http.post('credential/createTemporary', { ...params })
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

/**
 * Credential 模块 — 凭证资源 CRUD、归属、任务授权记录与使用记录
 *
 * POST /api/credential/{action}
 *
 * 安全契约：
 * - list / create / update / get 都只返回元数据（不含 envText 与文件 content）
 * - reveal 是唯一明文入口，返回 envText 与文件 content（编辑页主动查看时调用）
 * - 写接口 files 只传 name/content/contentEncoding，不传 id/sizeBytes
 * - 编辑时用 upsertFiles（有 id 改、无 id 按规范化名 upsert）+ removeFiles（按 id）做增量
 * - 编辑时 envText：省略=不改、null=清空、非空=覆盖、''=报错
 * - 归属创建时为 personal/team；之后可改为团队（个人→团队、团队→团队），不支持团队→个人；task 只读
 * - 自动带上只属于团队凭证
 */

import type { HttpClient } from '../http-transport.js'

export type CredentialScope = 'personal' | 'team' | 'task'

export type CredentialUsageOutcome = 'success' | 'failure'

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

/** credential/list、get、create、update 共用的元数据形状（不含秘密）。 */
export interface CredentialSummary {
  id: number
  name: string
  description: string
  instructions: string
  envConfigured: boolean
  scope: CredentialScope
  teamId: number | null
  teamName: string | null
  ownerUserId: number | null
  ownerName: string | null
  taskId: number | null
  taskTitle: string | null
  autoMaterialize: boolean
  /** 所有 open 任务中引用该凭证的任务数（与 credential/usage 同口径）。 */
  taskCount: number
  /** 归属个人 owner 停用；冻结凭证不可用。团队已删的凭证按不存在处理，不会返回。 */
  frozen: boolean
  files: CredentialFileMeta[]
  createdAt: number
  updatedAt: number
}

export type CredentialDetail = CredentialSummary

export interface CredentialUsageItem {
  id: number
  createdAt: number
  credentialId: number
  credentialName: string | null
  taskId: number | null
  taskTitle: string | null
  agentId: number | null
  agentName: string | null
  computerId: number | null
  computerName: string | null
  outcome: CredentialUsageOutcome
  errorCode: string | null
  errorMessage: string | null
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

/**
 * 创建凭证。scope 必填且无默认值：
 * - personal 只能人类调用，owner=本人；
 * - team 必须传 teamId（需可读该团队）；
 * - task 必须传 taskId（Agent 只能传当前任务）。
 */
export interface CreateCredentialParams {
  scope: CredentialScope
  teamId?: number
  taskId?: number
  name: string
  description?: string
  instructions?: string
  envText?: string
  /** undefined=无文件，[]=空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
}

/** credential/update 是唯一编辑入口（合并原 save 的乐观锁与文件增量能力）。 */
export interface UpdateCredentialParams {
  id: number
  /** 改归属：目标团队必须可读；只支持个人→团队、团队→团队 */
  teamId?: number
  name?: string
  description?: string
  instructions?: string
  /** 省略=不改；null=清空；非空=覆盖；''=报错 */
  envText?: string | null
  /** 仅团队凭证可切换；其他归属传 true 报 InvalidParams */
  autoMaterialize?: boolean
  /** undefined=文件不变，[]=清空，非空=完整文件快照 */
  files?: CredentialFileWrite[]
  /** 增量：有 id 改、无 id 按规范化名 upsert */
  upsertFiles?: CredentialFileUpsert[]
  /** 按 id 删除文件 */
  removeFiles?: Array<{ id: number }>
  /** 省略=不做乐观校验；提供则冲突返回 ObjectModified(409) */
  expectedUpdatedAt?: number
}

export interface TemporaryCredentialResult {
  credentialId: number
  name: string
  sizeBytes: number
  createdAt: number
}

export interface CredentialUsageParams {
  /** 与 taskId 必须且只能传一个 */
  credentialId?: number
  taskId?: number
  /** 默认 20，最大 100 */
  limit?: number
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

  /** 从模型配置生成任务临时凭证：服务端读取 Key/地址/模型清单并快照。 */
  createTemporaryFromModelProvider(params: {
    taskId: number
    modelProviderId: number
  }): Promise<TemporaryCredentialResult> {
    return this.#http.post('credential/createTemporaryFromModelProvider', { ...params })
  }

  update(params: UpdateCredentialParams): Promise<CredentialSummary> {
    return this.#http.post('credential/update', { ...params })
  }

  /** 软删凭证；任务凭证卡/daemon 上下文读侧过滤，不可恢复。 */
  delete(params: { id: number }): Promise<{ deleted: true }> {
    return this.#http.post('credential/delete', { ...params })
  }

  /** materialize 使用记录（成功 + 失败）；只读。 */
  usage(params: CredentialUsageParams): Promise<{ items: CredentialUsageItem[] }> {
    return this.#http.post('credential/usage', { ...params })
  }
}

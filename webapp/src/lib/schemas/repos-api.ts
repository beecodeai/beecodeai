/**
 * Repo 类型 — 任务驱动 APP 的 Repo RPC API
 */

export type RepoType = 'git' | 'local_path' | 'empty'

interface RepoBase {
  id: number
  name: string
  repoType: RepoType
  computerId: number | null
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  /** 关联的凭证 ID 列表（无需在任务中 @ 即默认可用） */
  credentialIds: number[]
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface RepoListResponse extends RepoBase {
  initSource: 'repo_file' | 'database'
  workdirCacheSource: 'repo_file' | 'database'
}

export interface RepoResponse extends RepoBase {
  initSh: string | null
  workdirCacheJson: string | null
}

export interface CreateRepoParams {
  name: string
  repoType: RepoType
  computerId?: number | null
  gitUrl?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
  /** 关联的凭证 ID 列表 */
  credentialIds?: number[]
}

export interface UpdateRepoParams {
  id: number
  computerId?: number | null
  name?: string
  gitUrl?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
  /** 关联的凭证 ID 列表 */
  credentialIds?: number[]
}

/**
 * Repo 类型 — 任务驱动 APP 的 Repo REST API
 */

export type RepoType = 'git' | 'local_path'

interface RepoBase {
  id: string
  repoType: RepoType
  computerId: string | null
  gitUrl: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: boolean
  /** 关联的凭证 ID 列表（无需在任务中 @ 即默认可用） */
  credentialIds: string[]
  createdAt: number
  updatedAt: number
}

export interface RepoListResponse extends RepoBase {
  init_source: 'repo_file' | 'database'
  workdir_cache_source: 'repo_file' | 'database'
}

export interface RepoResponse extends RepoBase {
  initSh: string | null
  workdirCacheJson: string | null
}

export interface CreateRepoParams {
  id: string
  repoType: RepoType
  computerId?: string | null
  gitUrl?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
  /** 关联的凭证 ID 列表 */
  credentialIds?: string[]
}

export interface UpdateRepoParams {
  id: string
  gitUrl?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  localPath?: string | null
  allowInitScript?: boolean
  initSh?: string | null
  workdirCacheJson?: string | null
  /** 关联的凭证 ID 列表 */
  credentialIds?: string[]
}

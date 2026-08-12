/**
 * Repo 类型 — 任务驱动 APP 的 Repo REST API
 */

export type RepoType = 'git' | 'local_path'

interface RepoBase {
  id: string
  repo_type: RepoType
  computer_id: string | null
  git_url: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  local_path: string | null
  allow_init_script: boolean
  /** 关联的凭证 ID 列表（无需在任务中 @ 即默认可用） */
  credential_ids: string[]
  created_at: number
  updated_at: number
}

export interface RepoListResponse extends RepoBase {
  init_source: 'repo_file' | 'database'
  workdir_cache_source: 'repo_file' | 'database'
}

export interface RepoResponse extends RepoBase {
  init_sh: string | null
  workdir_cache_json: string | null
}

export interface CreateRepoParams {
  id: string
  repo_type: RepoType
  computer_id?: string | null
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  init_sh?: string | null
  workdir_cache_json?: string | null
  /** 关联的凭证 ID 列表 */
  credential_ids?: string[]
}

export interface UpdateRepoParams {
  id: string
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  init_sh?: string | null
  workdir_cache_json?: string | null
  /** 关联的凭证 ID 列表 */
  credential_ids?: string[]
}

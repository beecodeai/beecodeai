/**
 * Repo 类型 — 任务驱动 APP 的 Repo REST API
 */

export type RepoType = 'git' | 'local_path'

export interface RepoResponse {
  id: string
  repo_type: RepoType
  git_url: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  local_path: string | null
  allow_init_script: boolean
  /** 关联的数据源 ID 列表（无需在任务中 @ 即默认可用） */
  data_source_ids: string[]
  created_at: number
  updated_at: number
}

export interface CreateRepoParams {
  id: string
  repo_type?: RepoType
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  /** 关联的数据源 ID 列表 */
  data_source_ids?: string[]
}

export interface UpdateRepoParams {
  id: string
  repo_type?: RepoType
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  /** 关联的数据源 ID 列表 */
  data_source_ids?: string[]
}

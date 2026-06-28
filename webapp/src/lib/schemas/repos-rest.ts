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
}

export interface UpdateRepoParams {
  id: string
  repo_type?: RepoType
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
}

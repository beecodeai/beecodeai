/**
 * Repo 类型 — 任务驱动 APP 的 Repo REST API
 */

export interface RepoResponse {
  id: string
  git_url: string | null
  branch: string
  description: string | null
  subdirectory: string | null
  created_at: number
  updated_at: number
}

export interface CreateRepoParams {
  id: string
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
}

export interface UpdateRepoParams {
  id: string
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
}

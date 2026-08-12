/**
 * Project 相关类型 — daemon 实体 CRUD wire 类型（project module/{list,get,create,update}）
 */

export interface ProjectResponse {
  id: string
  display_name: string
  git_url: string
  branch: string
  created_at: number
  updated_at: number
}

export interface CreateProjectParams {
  id: string
  display_name?: string
  git_url?: string
  branch?: string
}

export interface UpdateProjectParams {
  display_name?: string
  git_url?: string
  branch?: string
}

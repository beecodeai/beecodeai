/**
 * Project 相关类型 — daemon 实体 CRUD wire 类型（project module/{list,get,create,update}）
 */

export interface ProjectResponse {
  id: string
  displayName: string
  gitUrl: string
  branch: string
  createdAt: number
  updatedAt: number
}

export interface CreateProjectParams {
  id: string
  displayName?: string
  gitUrl?: string
  branch?: string
}

export interface UpdateProjectParams {
  displayName?: string
  gitUrl?: string
  branch?: string
}

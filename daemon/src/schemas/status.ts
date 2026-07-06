/**
 * Status 类型 — daemon 健康检查响应
 */

export interface StatusResponse {
  status: string
  version: string
  sdk_version: string
  active_queries: number
  env: string
}

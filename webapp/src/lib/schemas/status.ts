/**
 * Status 类型 — Server 健康检查响应
 */

export interface StatusResponse {
  status: string
  version: string
  sdkVersion: string
  activeQueries: number
}

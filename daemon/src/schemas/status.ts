/**
 * Status 类型 — daemon 健康检查响应
 */

export interface StatusResponse {
  status: string
  version: string
  sdk_version: string
  active_queries: number
  env: string
  /** ResourceMonitor PSI 健康状态（monitor 未启动时不返回） */
  resource_monitor?: {
    psi: {
      memory: 'unknown' | 'ok' | 'error'
      io: 'unknown' | 'ok' | 'error'
      path: string
    }
  }
}

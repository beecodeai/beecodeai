/**
 * Status 类型 — daemon 健康检查响应
 */

export interface StatusResponse {
  status: string
  buildId?: string
  sdkVersion: string
  activeQueries: number
  env: string
  /** ResourceMonitor PSI 健康状态（monitor 未启动时不返回） */
  resourceMonitor?: {
    psi: {
      memory: 'unknown' | 'ok' | 'error'
      io: 'unknown' | 'ok' | 'error'
      path: string
    }
  }
}

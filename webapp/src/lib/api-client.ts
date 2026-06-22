/**
 * API Client — 直接 HTTP POST 工具函数
 *
 * 用于尚未有 SDK 模块的新 API（task, comment, repo, session）。
 * 等 SDK 模块创建后，store 可以迁移到使用 SDK 模块。
 *
 * POST /api/{module}/{action}
 */
import { getDaemonUrl } from '@/services/agent-client'

export async function apiPost<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const host = getDaemonUrl()
  if (!host) throw new Error('未连接 daemon')

  const url = `http://${host}/api/${method}`
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })

  if (!response.ok) {
    let message: string
    try {
      const body = await response.json()
      message = body.message ?? `HTTP ${response.status}`
    } catch {
      message = `HTTP ${response.status}`
    }
    throw new Error(message)
  }

  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

import { STORAGE_KEYS } from '@/constants/config'
import { isCapacitor, isTauri } from '@/utils/platform'

let cachedServerUrl: string | null = null

export function normalizeServerUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('服务器地址必须是完整的 http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('服务器地址只支持 http 或 https')
  }
  if (!url.hostname) {
    throw new Error('服务器地址必须包含主机名')
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('服务器地址不能包含路径、查询参数或片段')
  }
  return url.origin
}

export function getServerUrl(): string | null {
  if (cachedServerUrl) return cachedServerUrl
  const stored = localStorage.getItem(STORAGE_KEYS.SERVER_URL)
  if (!stored) {
    // 只替换「未保存」的兜底：Tauri origin 不是 Server，桌面不预填；
    // 已保存的 URL 不受影响（见下方 normalizeServerUrl）。
    return import.meta.env.PROD && !isCapacitor() && !isTauri() ? window.location.origin : null
  }
  try {
    cachedServerUrl = normalizeServerUrl(stored)
    return cachedServerUrl
  } catch {
    return null
  }
}

export function setServerUrl(input: string): string {
  const normalized = normalizeServerUrl(input)
  cachedServerUrl = normalized
  localStorage.setItem(STORAGE_KEYS.SERVER_URL, normalized)
  return normalized
}

export function clearServerUrl(): void {
  cachedServerUrl = null
  localStorage.removeItem(STORAGE_KEYS.SERVER_URL)
}

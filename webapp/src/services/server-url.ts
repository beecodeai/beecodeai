import { STORAGE_KEYS } from '@/constants/config'
import { isCapacitor } from '@/utils/platform'

let cachedServerUrl: string | null = null

export function normalizeServerUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('Server 地址必须是完整的 http(s) URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Server 地址只支持 http 或 https')
  }
  if (!url.hostname) {
    throw new Error('Server 地址必须包含主机名')
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('Server 地址不能包含路径、查询参数或片段')
  }
  return url.origin
}

export function getServerUrl(): string | null {
  if (cachedServerUrl) return cachedServerUrl
  const stored = localStorage.getItem(STORAGE_KEYS.SERVER_URL)
  if (!stored) return import.meta.env.PROD && !isCapacitor() ? window.location.origin : null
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

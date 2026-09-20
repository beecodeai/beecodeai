import type { ObservationOutcome, ProxyMode } from '@/lib/sdk/modules/model-observation'

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value < 1000) return `${Math.round(value)}ms`
  return `${(value / 1000).toFixed(1)}s`
}

export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}K`
  return `${(value / 1_000_000).toFixed(2)}M`
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(2)} MB`
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${(value * 100).toFixed(1)}%`
}

export function formatSpeed(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${value.toFixed(1)} tok/s`
}

export function formatClock(value: number): string {
  const date = new Date(value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const OUTCOME_LABELS: Record<ObservationOutcome, string> = {
  completed: '完成',
  httpError: 'HTTP 错误',
  networkError: '网络错误',
  timeout: '超时',
  cancelled: '中断',
  parseIncomplete: '流内错误',
}

export const PROXY_LABELS: Record<ProxyMode, string> = {
  direct: '直连',
  http: 'HTTP 代理',
  https: 'HTTPS 代理',
  socks: 'SOCKS 代理',
  unknown: '未知',
}

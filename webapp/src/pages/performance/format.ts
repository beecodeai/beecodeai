import type { PerformanceOutcome, ProxyMode } from '@/lib/sdk/modules/model-performance'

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

export const OUTCOME_LABELS: Record<PerformanceOutcome, string> = {
  completed: '完成',
  httpError: 'HTTP 错误',
  networkError: '网络错误',
  timeout: '网关兜底超时',
  cancelled: '中断',
  streamError: '流内错误',
}

export const ENDPOINT_LABELS: Record<
  import('@/lib/sdk/modules/model-performance').PerformanceEndpointClass,
  string
> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat',
  'openai.responses': 'OpenAI Responses',
  other: '其他（非模型）',
}

export const PROXY_SOURCE_LABELS: Record<string, string> = {
  login_env: '经环境代理',
  system_proxy: '经系统代理',
  no_proxy: '按 NO_PROXY 直连',
  not_applicable: '该协议无代理配置，直连',
  none: '未配置代理，直连',
  invalid_proxy: '代理地址无效，已直连',
  system_pac_unsupported: 'PAC 自动代理暂不支持，已直连',
}

export const COMPRESSION_LABELS: Record<string, string> = {
  none: '无',
  gzip: 'gzip',
  br: 'br',
  deflate: 'deflate',
  zstd: 'zstd',
  other: '其他',
}

export function formatDateTime(value: number): string {
  const date = new Date(value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function formatTextField(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

export const PROXY_LABELS: Record<ProxyMode, string> = {
  direct: '直连',
  http: 'HTTP 代理',
  https: 'HTTPS 代理',
  socks: 'SOCKS 代理',
  unknown: '未知',
}

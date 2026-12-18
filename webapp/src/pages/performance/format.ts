import type { PerformanceOutcome, ProxyMode } from '@/lib/sdk/modules/model-performance'
import { formatTokens as formatTokensShared } from '@/pages/usage/usage-format'
import { formatBytes as formatBytesShared } from '@/utils/format-bytes'

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  if (value < 1000) return `${Math.round(value)}ms`
  return `${(value / 1000).toFixed(1)}s`
}

export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return formatTokensShared(value)
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return formatBytesShared(value)
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${(value * 100).toFixed(1)}%`
}

export function formatMsRange(range: { p50: number | null; p95: number | null }): string {
  if (range.p50 === null || range.p95 === null) return '—'
  return `${formatMs(range.p50)} - ${formatMs(range.p95)}`
}

/** P50–P95 同单位时只在末尾写一次单位，减少首页值宽度。 */
export function formatMsCompactRange(range: { p50: number | null; p95: number | null }): string {
  if (range.p50 === null || range.p95 === null) return '—'
  const p50 = formatMs(range.p50)
  const p95 = formatMs(range.p95)
  const unit = p95.endsWith('ms') ? 'ms' : p95.endsWith('s') ? 's' : null
  const sameUnit =
    unit === 'ms' ? p50.endsWith('ms') : unit === 's' && p50.endsWith('s') && !p50.endsWith('ms')
  if (unit && sameUnit) return `${p50.slice(0, -unit.length)} - ${p95}`
  return `${p50} - ${p95}`
}

export function formatTokenRange(range: { p50: number | null; p95: number | null }): string {
  if (range.p50 === null || range.p95 === null) return '—'
  return `${formatTokens(range.p50)} - ${formatTokens(range.p95)}`
}

export function formatByteRange(range: { p50: number | null; p95: number | null }): string {
  if (range.p50 === null || range.p95 === null) return '—'
  return `${formatBytes(range.p50)} - ${formatBytes(range.p95)}`
}

export function formatSpeed(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return `${value.toFixed(1)} tok/s`
}

/** 本地短时间：MM-DD HH:mm。 */
export function formatClock(value: number): string {
  const date = new Date(value)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const OUTCOME_LABELS: Record<PerformanceOutcome, string> = {
  completed: '完成',
  httpError: 'HTTP 错误',
  networkError: '网络错误',
  timeout: '超时',
  cancelled: '客户端中断',
  streamError: '流内错误',
  contentFilter: '内容安全拦截',
}

/** 未知 outcome 兜底：APP 与 daemon 版本错位时显示原值，不渲染 undefined。 */
export function outcomeLabel(value: string): string {
  return OUTCOME_LABELS[value as PerformanceOutcome] ?? value
}

export const ENDPOINT_LABELS: Record<
  import('@/lib/sdk/modules/model-performance').PerformanceEndpointClass,
  string
> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat',
  'openai.responses': 'OpenAI Responses',
  'google.generative-ai': 'Google Gemini',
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

/** errorClass 是网关/上游的原始错误名，界面需要可读文案（P7）。 */
export const ERROR_CLASS_LABELS: Record<string, string> = {
  AbortError: '客户端断开',
  TypeError: '连接失败',
  no_response: '无响应',
  gateway_timeout: '网关兜底',
  stream_closed: '流提前结束',
  decompress_failed: '响应解码失败',
  overloaded_error: '上游过载',
}

/** 列表行用短文案；无错误时为 null，未知错误名原样返回便于排查。 */
export function errorClassLabel(value: string | null | undefined): string | null {
  if (!value) return null
  return ERROR_CLASS_LABELS[value] ?? value
}

/** 详情抽屉用：已识别的给「中文（原始）」，保留原始名用于诊断。 */
export function formatErrorClass(value: string | null | undefined): string {
  if (!value) return '—'
  const label = ERROR_CLASS_LABELS[value]
  return label ? `${label}（${value}）` : value
}

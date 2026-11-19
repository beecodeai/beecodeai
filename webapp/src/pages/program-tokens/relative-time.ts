import { formatDateTime } from '@/utils/time-format'

/** 最近使用：只做粗粒度相对时间，超过一天直接给完整时间。 */
export function lastUsedLabel(value: number | null): string {
  if (value === null) return '从未使用'
  const diff = Date.now() - value
  if (diff < 60_000) return '最近使用 刚刚'
  if (diff < 3_600_000) return `最近使用 ${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `最近使用 ${Math.floor(diff / 3_600_000)} 小时前`
  return `最近使用 ${formatDateTime(value)}`
}

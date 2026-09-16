/**
 * 资源熔断诊断文案的唯一构造点（Task 43445）。
 *
 * 纯函数、无 IO：ResourceMonitor / StallDetector / 审计日志共用同一份文案，
 * 避免多处各写一套导致漂移。文案面向 Agent（只保留会改变行动的信息），
 * 同时作为 Human 可见的 `SessionTerminated.notice` 正文。
 */

export interface CircuitBreakerNoticeInput {
  /** cpu | memory | io | pids | progress（resource-monitor 的维度与 stall-detector 的 progress） */
  dimension: string
  metrics: Readonly<Record<string, number | string>>
  sustainedMs: number
  action: 'interrupt' | 'kill'
  /** 仅 progress 维度使用：quiet-hot | spam-hot */
  stallType?: string
}

const DIMENSION_LABELS: Record<string, string> = {
  cpu: 'CPU 持续满载',
  memory: '内存持续高压',
  io: 'IO 持续高压',
  pids: '进程数接近上限',
  progress: '运行进度停滞',
}

const STALL_LABELS: Record<string, string> = {
  'quiet-hot': '长时间无新输出但持续占用 CPU',
  'spam-hot': '持续高频空转输出',
}

function dimensionLabel(input: CircuitBreakerNoticeInput): string {
  if (input.dimension === 'progress' && input.stallType) {
    const stallLabel = STALL_LABELS[input.stallType]
    if (stallLabel) return stallLabel
  }
  return DIMENSION_LABELS[input.dimension] ?? input.dimension
}

function formatMetricValue(value: number | string): string {
  if (typeof value !== 'number') return value
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/**
 * 生成熔断诊断文案。`sustainedMs` 单独入参、不再从 metrics 里重复展示；
 * 其余结构化指标按 `key=value` 平铺，保留可复算的原始数值。
 */
export function buildCircuitBreakerNotice(input: CircuitBreakerNoticeInput): string {
  const label = dimensionLabel(input)
  const metricParts = Object.entries(input.metrics)
    .filter(([key]) => key !== 'sustainedMs')
    .map(([key, value]) => `${key}=${formatMetricValue(value)}`)

  const head =
    input.action === 'kill'
      ? `⚠️ 系统提醒：你的会话因「${label}」被资源熔断终止。`
      : `⚠️ 系统提醒：你的会话因「${label}」触发资源熔断预警；继续消耗会被系统终止。`

  const lines = [head]
  if (metricParts.length > 0) lines.push(`- 触发指标: ${metricParts.join(', ')}`)
  if (Number.isFinite(input.sustainedMs) && input.sustainedMs > 0) {
    lines.push(`- 持续: ${(input.sustainedMs / 1000).toFixed(1)}s`)
  }
  lines.push('')
  lines.push(
    '请先确认并停止会持续消耗该资源的行为（死循环、无限递归、无限派生子进程、内存泄漏等），改好后再继续；否则该会话会被再次终止。',
  )
  return lines.join('\n')
}

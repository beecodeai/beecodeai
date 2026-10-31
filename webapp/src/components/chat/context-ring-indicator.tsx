/**
 * ContextRingIndicator — 上下文窗口使用量圆形环形指示器
 *
 * 纯展示组件：SVG 圆环，填充角度表示使用比例，颜色表示状态。
 * 无数据时不渲染。
 */
import { cn } from '@/lib/utils'

interface ContextRingIndicatorProps {
  contextUsage: { used: number; total: number } | null
  className?: string
  size?: number
}

export function ContextRingIndicator({
  contextUsage,
  className,
  size = 22,
}: ContextRingIndicatorProps) {
  if (!contextUsage || contextUsage.total <= 0) return null

  const stroke = 2.5
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  const ratio = Math.min(contextUsage.used / contextUsage.total, 1)
  const offset = circumference * (1 - ratio)

  const colorClass =
    ratio >= 0.8 ? 'text-destructive' : ratio >= 0.6 ? 'text-yellow-500' : 'text-primary'

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn('shrink-0', colorClass, className)}
      role="img"
      aria-label={`上下文用量 ${Math.round(ratio * 100)}%`}
    >
      {/* Background ring */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        opacity={0.15}
      />
      {/* Usage arc */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        className="transition-[stroke-dashoffset] duration-500"
      />
    </svg>
  )
}

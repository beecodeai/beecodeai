/**
 * 系统页概览区展示组件 — 人话结论横幅 / PSI 圆点 / 信息行
 */

import { AlertTriangle, CheckCircle2, Info, WifiOff } from 'lucide-react'
import type { PsiLevel } from '@/lib/schemas/computer-capabilities'
import { cn } from '@/lib/utils'
import { psiDotColor, psiLabel } from './resource-format'
import { type ComputerStatusSummary, STATUS_TONE_STYLE, type StatusTone } from './status-summary'

/** 详情横幅图标（颜色共用 STATUS_TONE_STYLE） */
const TONE_ICON: Record<StatusTone, React.ElementType> = {
  ok: CheckCircle2,
  attention: AlertTriangle,
  danger: AlertTriangle,
  offline: WifiOff,
  muted: Info,
}

/** 详情页结论横幅：一句话结论 + 人话问题列表 */
export function StatusBanner({
  summary,
  lastKnown,
}: {
  summary: ComputerStatusSummary
  lastKnown?: boolean
}) {
  const style = STATUS_TONE_STYLE[summary.tone]
  const Icon = TONE_ICON[summary.tone]
  return (
    <div className={cn('flex items-start gap-2 px-4 py-3', style.bg)}>
      <Icon size={18} className={cn('mt-0.5 shrink-0', style.text)} />
      <div className="min-w-0">
        <p className={cn('text-scroll text-sm font-medium', style.text)}>
          {lastKnown ? `上次状态：${summary.headline}` : summary.headline}
        </p>
        {summary.issues.map((issue) => (
          <p key={issue} className="mt-0.5 text-scroll text-xs text-muted-foreground">
            {issue}
          </p>
        ))}
      </div>
    </div>
  )
}

export function PsiPill({ label, level }: { label: string; level: PsiLevel }) {
  return (
    <span className="flex items-center gap-1.5 text-sm text-foreground/80">
      <span className={cn('h-2 w-2 rounded-full', psiDotColor(level))} />
      {label} {psiLabel(level)}
    </span>
  )
}

export function InfoRow({
  icon: Icon,
  label,
  value,
  className,
  align = 'right',
  mono = true,
  description,
}: {
  icon: React.ElementType
  label: string
  value: React.ReactNode
  /** 值颜色覆盖；不传用默认前景色 */
  className?: string
  align?: 'right' | 'left'
  mono?: boolean
  /** 值下方的小字说明（异常原因等） */
  description?: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <Icon size={18} className="shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-[15px] text-foreground/70">{label}</span>
      <span className={cn('min-w-0 flex-1', align === 'right' ? 'text-right' : 'text-left')}>
        <span
          className={cn(
            'block text-scroll text-sm text-foreground',
            mono && 'font-mono',
            className,
          )}
        >
          {value}
        </span>
        {description !== undefined && description !== null && (
          <span className="mt-0.5 block text-scroll text-xs text-destructive/80">
            {description}
          </span>
        )}
      </span>
    </div>
  )
}

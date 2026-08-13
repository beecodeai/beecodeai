/**
 * 系统页概览区展示组件 — 健康横幅 / PSI 圆点 / 信息行
 */

import { AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react'
import type { PsiLevel } from '@/lib/schemas/computer-capabilities'
import { cn } from '@/lib/utils'
import { type HealthLevel, psiDotColor, psiLabel } from './resource-format'

const HEALTH_STYLE: Record<HealthLevel, { bg: string; text: string; icon: React.ElementType }> = {
  ok: { bg: 'bg-emerald-500/10', text: 'text-emerald-600', icon: CheckCircle2 },
  busy: { bg: 'bg-yellow-500/10', text: 'text-yellow-600', icon: AlertTriangle },
  critical: { bg: 'bg-destructive/10', text: 'text-destructive', icon: AlertTriangle },
  degraded: { bg: 'bg-destructive/10', text: 'text-destructive', icon: ShieldAlert },
}

export function HealthBanner({ level, text }: { level: HealthLevel; text: string }) {
  const style = HEALTH_STYLE[level]
  const Icon = style.icon
  return (
    <div className={cn('flex items-center gap-2 px-4 py-3', style.bg)}>
      <Icon size={18} className={cn('shrink-0', style.text)} />
      <span className={cn('text-sm font-medium', style.text)}>{text}</span>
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
}: {
  icon: React.ElementType
  label: string
  value: string
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <Icon size={18} className="shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-[15px] text-foreground/70">{label}</span>
      <span className="flex-1 truncate text-right font-mono text-sm text-foreground">{value}</span>
    </div>
  )
}

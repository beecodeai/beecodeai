import type { ReactNode } from 'react'
import { type RRuleDraft, rruleToDraft } from '@/lib/rrule-draft'
import { deviceTimeZone } from '@/lib/timezone'
import { cn } from '@/lib/utils'

export type TriggerMode = 'manual' | 'scheduled'

export interface RecurringFormState {
  isRecurring: boolean
  triggerMode: TriggerMode
  /** RRuleDraft；triggerMode='manual' 时强制为 { kind: 'manual' } */
  draft: RRuleDraft
}

export const DEFAULT_RECURRING_STATE: RecurringFormState = {
  isRecurring: false,
  triggerMode: 'manual',
  draft: { kind: 'manual' },
}

/** 从任务字段还原 RecurringFormState（正确反向解析 RRULE）。 */
export function recurringStateFromData(data: {
  isRecurring?: boolean
  recurrenceRule?: string | null
  dtstart?: number | null
  timezone?: string | null
}): RecurringFormState {
  if (!data.isRecurring) return DEFAULT_RECURRING_STATE
  return {
    isRecurring: true,
    triggerMode: data.recurrenceRule ? 'scheduled' : 'manual',
    draft: rruleToDraft(
      data.recurrenceRule ?? null,
      data.dtstart ?? null,
      data.timezone || deviceTimeZone(),
    ),
  }
}

// ─── RadioPill — 胶囊单选按钮 ─────────────────────────────────────

export function RadioPill({
  label,
  selected,
  onClick,
  disabled,
  icon,
  className,
  variant = 'solid',
}: {
  label: string
  selected: boolean
  onClick: () => void
  disabled?: boolean
  icon?: ReactNode
  className?: string
  /** solid：主色实心（默认）；soft：浅主色底 + 主色字，给弹层里的模式选择，避免和底部确认按钮抢焦点。 */
  variant?: 'solid' | 'soft'
}) {
  const selectedStyle =
    variant === 'soft'
      ? 'bg-[#EAF3FE] text-[#1976D2] border border-[#1976D2]'
      : 'bg-primary text-primary-foreground'
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex items-center justify-center gap-1 px-3.5 py-1.5 rounded-full text-[14px] transition-colors',
        selected ? selectedStyle : 'border border-border text-foreground',
        disabled ? 'opacity-60 cursor-not-allowed' : !selected && 'active:bg-muted/50',
        className,
      )}
    >
      {icon}
      {label}
    </button>
  )
}

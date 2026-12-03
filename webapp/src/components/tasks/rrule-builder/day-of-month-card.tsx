/**
 * DayOfMonthCard — 每月几号多选卡片（仅每月频率显示）
 *
 * 支持 1–31 号网格 + 「最后一天」「倒数第二天」语义（rrule BYMONTHDAY=-1 / -2）
 */

import { Calendar } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SectionLabel } from './freq-card'

/** 表示「最后一天」的特殊值（rrule BYMONTHDAY=-1） */
const LAST_DAY = -1
/** 表示「倒数第二天」的特殊值（rrule BYMONTHDAY=-2） */
const SECOND_TO_LAST = -2

interface DayOfMonthCardProps {
  daysOfMonth: number[]
  onChange: (daysOfMonth: number[]) => void
}

export function DayOfMonthCard({ daysOfMonth, onChange }: DayOfMonthCardProps) {
  const toggle = (day: number) => {
    if (daysOfMonth.includes(day)) {
      onChange(daysOfMonth.filter((d) => d !== day))
    } else {
      onChange([...daysOfMonth, day])
    }
  }

  return (
    <div className="bg-background rounded-2xl p-4 space-y-3">
      <SectionLabel
        icon={<Calendar size={16} className="text-primary" />}
        label="每月几号（多选）"
      />

      {/* 特殊日期：最后一天 / 倒数第二天 */}
      <div className="flex gap-2">
        <SpecialDayChip
          active={daysOfMonth.includes(LAST_DAY)}
          onClick={() => toggle(LAST_DAY)}
          label="最后一天"
        />
        <SpecialDayChip
          active={daysOfMonth.includes(SECOND_TO_LAST)}
          onClick={() => toggle(SECOND_TO_LAST)}
          label="倒数第二天"
        />
      </div>

      {/* 1-31 网格 */}
      <div className="grid grid-cols-7 gap-1">
        {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => {
          const active = daysOfMonth.includes(day)
          return (
            <button
              key={day}
              type="button"
              onClick={() => toggle(day)}
              className={cn(
                'aspect-square w-full max-w-[44px] justify-self-center rounded-full flex items-center justify-center text-[12px] font-medium transition-all active:scale-95',
                active
                  ? 'border border-[#1976D2] bg-[#EAF3FE] text-[#1976D2]'
                  : 'border border-border bg-muted/40 text-muted-foreground',
              )}
            >
              {day}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function SpecialDayChip({
  active,
  onClick,
  label,
}: {
  active: boolean
  onClick: () => void
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'h-9 px-3 rounded-full text-[12px] font-medium transition-all active:scale-95',
        active
          ? 'border border-[#1976D2] bg-[#EAF3FE] text-[#1976D2]'
          : 'border border-border bg-muted/40 text-muted-foreground',
      )}
    >
      {label}
    </button>
  )
}

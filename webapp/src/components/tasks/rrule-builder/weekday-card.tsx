/**
 * WeekdayCard — 星期多选卡片（仅每周频率显示）
 */

import { Calendar } from 'lucide-react'
import { WEEKDAY_LABELS, WEEKDAYS, type Weekday } from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'
import { SectionLabel } from './freq-card'

interface WeekdayCardProps {
  weekdays: Weekday[]
  onChange: (weekdays: Weekday[]) => void
}

export function WeekdayCard({ weekdays, onChange }: WeekdayCardProps) {
  const toggle = (day: Weekday) => {
    if (weekdays.includes(day)) {
      onChange(weekdays.filter((d) => d !== day))
    } else {
      onChange([...weekdays, day])
    }
  }

  return (
    <div className="bg-background rounded-2xl p-4 space-y-3">
      <SectionLabel icon={<Calendar size={16} className="text-primary" />} label="星期（多选）" />
      <div className="grid grid-cols-7 gap-1">
        {WEEKDAYS.map((day) => {
          const active = weekdays.includes(day)
          return (
            <button
              key={day}
              type="button"
              onClick={() => toggle(day)}
              className={cn(
                'aspect-square w-full max-w-[44px] justify-self-center rounded-full flex items-center justify-center text-[13px] font-medium transition-all active:scale-95',
                active
                  ? 'border border-[#1976D2] bg-[#EAF3FE] text-[#1976D2]'
                  : 'border border-border bg-muted/40 text-muted-foreground',
              )}
            >
              {WEEKDAY_LABELS[day]}
            </button>
          )
        })}
      </div>
    </div>
  )
}

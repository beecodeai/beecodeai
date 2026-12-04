/**
 * EndCard — 结束重复卡片
 *
 * 上方：3 种类型一行 segmented（永不 / 按次数 / 按日期）
 * 下方：根据选中展开具体配置（提示文字 / 步进器 / 日历）
 */

import { Ban, Minus, Plus } from 'lucide-react'
import { DayPicker } from 'react-day-picker'
import { zhCN } from 'react-day-picker/locale'
import type { RecurrenceEnd } from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'
import { SectionLabel } from './freq-card'

interface EndCardProps {
  end: RecurrenceEnd
  onChange: (end: RecurrenceEnd) => void
}

export function EndCard({ end, onChange }: EndCardProps) {
  const selectNever = () => onChange({ kind: 'never' })
  const selectCount = () => {
    const count = end.kind === 'count' ? end.count : 10
    onChange({ kind: 'count', count })
  }
  const selectUntil = () => {
    const date =
      end.kind === 'until'
        ? end.date
        : (() => {
            const d = new Date()
            d.setMonth(d.getMonth() + 1)
            return d.getTime()
          })()
    onChange({ kind: 'until', date })
  }

  return (
    <div className="bg-background rounded-2xl p-4 space-y-3">
      <SectionLabel icon={<Ban size={16} className="text-primary" />} label="结束重复" />

      <div className="grid grid-cols-3 gap-1.5">
        <EndButton label="永不" active={end.kind === 'never'} onClick={selectNever} />
        <EndButton label="按次数" active={end.kind === 'count'} onClick={selectCount} />
        <EndButton label="按日期" active={end.kind === 'until'} onClick={selectUntil} />
      </div>

      {end.kind === 'never' && (
        <div className="text-[13px] text-muted-foreground text-center py-1">
          一直重复，直到手动停止
        </div>
      )}

      {end.kind === 'count' && (
        <div className="flex items-center justify-center gap-3 py-3 px-3 bg-muted/40 rounded-xl">
          <Stepper
            value={end.count}
            min={1}
            max={999}
            onChange={(count) => onChange({ kind: 'count', count })}
          />
          <span className="text-[14px] text-foreground">次</span>
        </div>
      )}

      {end.kind === 'until' && (
        <DatePickerInline value={end.date} onChange={(date) => onChange({ kind: 'until', date })} />
      )}
    </div>
  )
}

function EndButton({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'h-9 rounded-lg text-[13px] font-medium transition-all active:scale-95',
        active
          ? 'border border-[#1976D2] bg-[#EAF3FE] text-[#1976D2]'
          : 'border border-border bg-background text-muted-foreground',
      )}
    >
      {label}
    </button>
  )
}

function Stepper({
  value,
  min,
  max,
  onChange,
}: {
  value: number
  min: number
  max: number
  onChange: (v: number) => void
}) {
  return (
    <div className="flex items-center gap-2 bg-background rounded-lg px-2 py-1.5">
      <button
        type="button"
        onClick={() => value > min && onChange(value - 1)}
        disabled={value <= min}
        className="w-9 h-9 flex items-center justify-center rounded-full bg-background border border-border disabled:opacity-30 active:scale-95 transition-all"
      >
        <Minus size={14} color="var(--foreground)" />
      </button>
      <span className="text-[18px] font-semibold text-foreground tabular-nums min-w-[36px] text-center">
        {value}
      </span>
      <button
        type="button"
        onClick={() => value < max && onChange(value + 1)}
        disabled={value >= max}
        className="w-9 h-9 flex items-center justify-center rounded-full bg-background border border-border disabled:opacity-30 active:scale-95 transition-all"
      >
        <Plus size={14} color="var(--foreground)" />
      </button>
    </div>
  )
}

function DatePickerInline({
  value,
  onChange,
}: {
  value: number
  onChange: (date: number) => void
}) {
  const selected = new Date(value)
  return (
    <div className="bg-background rounded-xl border border-border p-4 flex justify-center rrule-end-calendar">
      <DayPicker
        mode="single"
        locale={zhCN}
        weekStartsOn={1}
        selected={selected}
        // 结束日期不能早于今天：过去的日期不可选，服务端也会拒绝。
        disabled={{ before: new Date(new Date().setHours(0, 0, 0, 0)) }}
        onSelect={(date) => {
          if (date) {
            date.setHours(selected.getHours(), selected.getMinutes(), 0, 0)
            onChange(date.getTime())
          }
        }}
      />
    </div>
  )
}

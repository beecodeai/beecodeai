/**
 * FreqCard — 频率卡片
 *
 * - 间隔步进器（每 N 分钟/小时/天/周/月）
 * - 5 种频率一行 segmented（分钟/小时/每天/每周/每月）
 */

import { Minus, Plus, Timer } from 'lucide-react'
import { FREQ_CONFIG, type FreqKind, type RRuleDraft } from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'

interface FreqCardProps {
  draft: RRuleDraft
  onSwitchFreq: (fk: FreqKind) => void
  onIntervalChange: (interval: number) => void
}

export function FreqCard({ draft, onSwitchFreq, onIntervalChange }: FreqCardProps) {
  const freqKind: FreqKind = draft.kind === 'manual' ? 'hourly' : draft.kind
  const interval = draft.kind === 'manual' ? 1 : draft.interval
  const config = FREQ_CONFIG[freqKind]
  const unitLabel = config.intervalUnit(interval)

  const decrease = () => {
    if (interval > 1) onIntervalChange(interval - 1)
  }
  const increase = () => {
    if (interval < config.intervalMax) onIntervalChange(interval + 1)
  }

  return (
    <div className="bg-background rounded-2xl p-4 space-y-3">
      <SectionLabel icon={<Timer size={16} className="text-primary" />} label="频率" />

      {/* 步进器 */}
      <div className="flex items-center justify-between bg-muted/40 rounded-xl py-2 px-3">
        <StepperButton onClick={decrease} disabled={interval <= 1}>
          <Minus size={14} color="var(--foreground)" />
        </StepperButton>
        <div className="flex items-baseline gap-1">
          <span className="text-[14px] text-muted-foreground">每</span>
          <span className="text-[24px] font-semibold text-foreground tabular-nums min-w-[24px] text-center">
            {interval}
          </span>
          <span className="text-[14px] text-foreground">{unitLabel}</span>
        </div>
        <StepperButton onClick={increase} disabled={interval >= config.intervalMax}>
          <Plus size={14} color="var(--foreground)" />
        </StepperButton>
      </div>

      {/* 5 个频率 segmented */}
      <div className="grid grid-cols-5 gap-1.5">
        {(['minutely', 'hourly', 'daily', 'weekly', 'monthly'] as FreqKind[]).map((fk) => (
          <FreqButton
            key={fk}
            label={FREQ_CONFIG[fk].label}
            active={freqKind === fk}
            onClick={() => onSwitchFreq(fk)}
          />
        ))}
      </div>
    </div>
  )
}

function FreqButton({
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

function StepperButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void
  disabled?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="w-9 h-9 flex items-center justify-center rounded-full bg-background shadow-sm border border-border disabled:opacity-30 active:scale-95 transition-all"
    >
      {children}
    </button>
  )
}

export function SectionLabel({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="flex items-center gap-2">
      {icon}
      <span className="text-[14px] font-semibold text-foreground">{label}</span>
    </div>
  )
}

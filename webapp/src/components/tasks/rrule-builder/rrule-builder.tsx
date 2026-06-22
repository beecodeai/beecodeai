/**
 * RRuleBuilder — RRULE 可视化构造器（参考滴答清单）
 *
 * 底部 Drawer 弹出，支持：
 * - 5 种频率（分钟/小时/天/周/月）一行 segmented + 间隔步进器
 * - 每周 → 星期多选
 * - 每月 → 几号多选（含「最后一天」语义）
 * - 触发时间 → iOS 风格滚轮（循环滚动）
 * - 结束重复 → 永不 / 按次数 / 按日期（一行 segmented + 下方展开）
 * - 实时预览
 *
 * 设计文档：参考 `prototype/` 中的可交互原型。
 */

import { Check, Clock, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import {
  createDefaultDraft,
  draftToPreview,
  type RRuleDraft,
  switchFreq,
  validateDraft,
} from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'
import { DayOfMonthCard } from './day-of-month-card'
import { EndCard } from './end-card'
import { FreqCard } from './freq-card'
import { WeekdayCard } from './weekday-card'
import { WheelTimePicker } from './wheel-time-picker'

interface RRuleBuilderProps {
  open: boolean
  initialValue: RRuleDraft | null
  onClose: () => void
  onConfirm: (draft: RRuleDraft) => void
}

export function RRuleBuilder({ open, initialValue, onClose, onConfirm }: RRuleBuilderProps) {
  const [draft, setDraft] = useState<RRuleDraft>(() => initialValue ?? createDefaultDraft())

  useEffect(() => {
    if (open) {
      setDraft(initialValue ?? createDefaultDraft())
    }
  }, [open, initialValue])

  const error = validateDraft(draft)
  const preview = draftToPreview(draft)

  const handleConfirm = () => {
    if (error) return
    onConfirm(draft)
  }

  const showTime = draft.kind === 'daily' || draft.kind === 'weekly' || draft.kind === 'monthly'

  return (
    <Drawer open={open} onOpenChange={(v) => !v && onClose()}>
      <DrawerContent className="max-h-[92vh]">
        {/* 标题栏 */}
        <DrawerHeader className="pb-2 flex items-center justify-between">
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-muted/40 active:scale-95 transition-all"
          >
            <X size={16} className="text-muted-foreground" />
          </button>
          <DrawerTitle className="text-center text-[16px]">设置重复规则</DrawerTitle>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!!error}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-primary text-primary-foreground disabled:bg-muted active:scale-95 transition-all"
          >
            <Check size={16} strokeWidth={2.5} />
          </button>
        </DrawerHeader>

        {/* 可滚动内容区 */}
        <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-2.5">
          <FreqCard
            draft={draft}
            onSwitchFreq={(fk) => setDraft(switchFreq(draft, fk))}
            onIntervalChange={(interval) => setDraft({ ...draft, interval } as RRuleDraft)}
          />

          {draft.kind === 'weekly' && (
            <WeekdayCard
              weekdays={draft.weekdays}
              onChange={(weekdays) => setDraft({ ...draft, weekdays } as RRuleDraft)}
            />
          )}

          {draft.kind === 'monthly' && (
            <DayOfMonthCard
              daysOfMonth={draft.daysOfMonth}
              onChange={(daysOfMonth) => setDraft({ ...draft, daysOfMonth } as RRuleDraft)}
            />
          )}

          {showTime && (
            <TimeCard
              time={draft.time}
              onChange={(time) => setDraft({ ...draft, time } as RRuleDraft)}
            />
          )}

          <EndCard
            end={draft.kind === 'manual' ? { kind: 'never' } : draft.end}
            onChange={(end) => setDraft({ ...draft, end } as RRuleDraft)}
          />
        </div>

        {/* 预览区（固定底部） */}
        <div className="bg-background border-t border-border px-4 py-3">
          <div
            className={cn(
              'rounded-xl px-3 py-2.5 text-center text-[14px] font-medium',
              error ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary',
            )}
          >
            {error ? `⚠️ ${error}` : `📝 ${preview}`}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  )
}

// ─── 时间卡片（内部） ──────────────────────────────────────────────

function TimeCard({
  time,
  onChange,
}: {
  time: { hour: number; minute: number }
  onChange: (t: { hour: number; minute: number }) => void
}) {
  return (
    <div className="bg-background rounded-2xl p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Clock size={16} className="text-primary" />
          <span className="text-[14px] font-semibold text-foreground">触发时间</span>
        </div>
        <div className="text-[16px] font-semibold text-primary tabular-nums">
          {String(time.hour).padStart(2, '0')}:{String(time.minute).padStart(2, '0')}
        </div>
      </div>

      <WheelTimePicker value={time} onChange={onChange} />
    </div>
  )
}

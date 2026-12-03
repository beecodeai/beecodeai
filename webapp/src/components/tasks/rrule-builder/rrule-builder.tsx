/**
 * RRuleBuilder — RRULE 可视化构造器（参考滴答清单）
 *
 * 手机底部 Drawer、桌面居中对话框（content 变体：桌面右上角 X / 底部「保存」；手机下滑或返回关闭），支持：
 * - 5 种频率（分钟/小时/天/周/月）一行 segmented + 间隔步进器
 * - 每周 → 星期多选
 * - 每月 → 几号多选（含「最后一天」语义）
 * - 触发时间 → iOS 风格滚轮（循环滚动）
 * - 结束重复 → 永不 / 按次数 / 按日期（一行 segmented + 下方展开）
 * - 实时预览
 *
 * 设计文档：参考 `prototype` 中的可交互原型。
 */

import { Clock } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import {
  createDefaultDraft,
  draftToSummary,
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

  const handleConfirm = () => {
    if (error) return
    onConfirm(draft)
  }

  // content 风格：桌面右上角 X 关闭、底部「保存」；手机底部抽屉、下滑/返回关闭。
  // 结果预览放在内容区最后一块，阅读顺序是「选项 → 结果 → 保存」。
  return (
    <Modal
      open={open}
      onOpenChange={(v) => !v && onClose()}
      variant="content"
      // 频率 / 星期 / 时间还没保存，点遮罩关闭会丢掉。
      maskClosable={false}
      title="设置重复规则"
      bodyClassName="px-3 pb-3"
      footer={
        <Button className="w-full" onClick={handleConfirm} disabled={!!error}>
          保存
        </Button>
      }
    >
      <RRuleFields draft={draft} onChange={setDraft} />
    </Modal>
  )
}

/** 规则字段（卡片 + 预览）。弹层与内嵌两种容器共用同一套字段与交互。 */
export function RRuleFields({
  draft,
  onChange,
}: {
  draft: RRuleDraft
  onChange: (draft: RRuleDraft) => void
}) {
  const error = validateDraft(draft)
  const preview = draftToSummary(draft, 'full')
  const showTime = draft.kind === 'daily' || draft.kind === 'weekly' || draft.kind === 'monthly'

  return (
    <div className="space-y-2.5">
      <FreqCard
        draft={draft}
        onSwitchFreq={(fk) => onChange(switchFreq(draft, fk))}
        onIntervalChange={(interval) => onChange({ ...draft, interval } as RRuleDraft)}
      />

      {draft.kind === 'weekly' && (
        <WeekdayCard
          weekdays={draft.weekdays}
          onChange={(weekdays) => onChange({ ...draft, weekdays } as RRuleDraft)}
        />
      )}

      {draft.kind === 'monthly' && (
        <DayOfMonthCard
          daysOfMonth={draft.daysOfMonth}
          onChange={(daysOfMonth) => onChange({ ...draft, daysOfMonth } as RRuleDraft)}
        />
      )}

      {showTime && (
        <TimeCard
          time={draft.time}
          onChange={(time) => onChange({ ...draft, time } as RRuleDraft)}
        />
      )}

      <EndCard
        end={draft.kind === 'manual' ? { kind: 'never' } : draft.end}
        onChange={(end) => onChange({ ...draft, end } as RRuleDraft)}
      />

      {/* 结果预览：选项改完立刻看到「每小时」「每周一 09:00」；错误也在这块显示。 */}
      <div
        className={cn(
          'rounded-xl px-3 py-2.5 text-center text-[14px] font-medium',
          error ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary',
        )}
      >
        {error ? `⚠️ ${error}` : `📝 ${preview}`}
      </div>
    </div>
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

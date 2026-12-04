/**
 * 重复规则的可视化字段（RRuleFields，按 RRuleDraft 渲染）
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
import { draftToSummary, type RRuleDraft, switchFreq, validateDraft } from '@/lib/rrule-draft'
import { deviceTimeZone } from '@/lib/timezone'
import { cn } from '@/lib/utils'
import { DayOfMonthCard } from './day-of-month-card'
import { EndCard } from './end-card'
import { FreqCard } from './freq-card'
import { WeekdayCard } from './weekday-card'
import { WheelTimePicker } from './wheel-time-picker'

export function RRuleFields({
  draft,
  timeZone,
  notice,
  onChange,
}: {
  draft: RRuleDraft
  /** 任务时区；与设备不同时在「触发时间」行标注。 */
  timeZone?: string
  /** 旧规则的通用提示；有值时结果预览行显示它，而不是草稿预览。 */
  notice?: string
  onChange: (draft: RRuleDraft) => void
}) {
  const error = validateDraft(draft)
  const preview = draftToSummary(draft, 'full', timeZone)
  const showTime = draft.kind === 'daily' || draft.kind === 'weekly' || draft.kind === 'monthly'
  const zoneLabel = timeZone && timeZone !== deviceTimeZone() ? timeZone : null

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
          timeZoneLabel={zoneLabel}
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
        {error ? `⚠️ ${error}` : notice ? `📝 ${notice}` : `📝 ${preview}`}
      </div>
    </div>
  )
}

// ─── 时间卡片（内部） ──────────────────────────────────────────────

function TimeCard({
  time,
  timeZoneLabel,
  onChange,
}: {
  time: { hour: number; minute: number }
  timeZoneLabel: string | null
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
          {timeZoneLabel && (
            <span className="ml-1 text-[13px] font-medium text-muted-foreground">
              {timeZoneLabel}
            </span>
          )}
        </div>
      </div>

      <WheelTimePicker value={time} onChange={onChange} />
    </div>
  )
}

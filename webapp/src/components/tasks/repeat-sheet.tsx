import { Clock, UserRound } from 'lucide-react'
import { useEffect, useState } from 'react'
import { RadioPill, type RecurringFormState } from '@/components/tasks/recurring-settings'
import { RRuleFields } from '@/components/tasks/rrule-builder/rrule-builder'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { createDefaultDraft } from '@/lib/rrule-draft'

type RepeatMode = 'none' | 'manual' | 'scheduled'

/** 重复设置层：三个等宽胶囊 + 规则卡片 + 底部「确认」；确认后才写进表单。 */
export function RepeatSheet({
  open,
  onClose,
  state,
  timeZone,
  notice,
  onConfirm,
}: {
  open: boolean
  onClose: () => void
  state: RecurringFormState
  /** 任务时区；与设备不同时在「触发时间」行标注。新建任务不传（就是设备时区）。 */
  timeZone?: string
  /** 旧规则（可视化构造器表达不了）的通用提示，落在结果预览行。 */
  notice?: string
  onConfirm: (state: RecurringFormState) => void
}) {
  const [draft, setDraft] = useState<RecurringFormState>(state)
  useEffect(() => {
    if (open) setDraft(state)
  }, [open, state])

  const mode: RepeatMode = !draft.isRecurring
    ? 'none'
    : draft.triggerMode === 'manual'
      ? 'manual'
      : 'scheduled'
  // 草稿一改，提示就让位给实时预览；旧规则的通用说明只在还没动手时出现。
  const untouched = JSON.stringify(draft) === JSON.stringify(state)

  const apply = (next: RepeatMode) => {
    if (next === 'none') {
      setDraft({
        ...draft,
        isRecurring: false,
        triggerMode: 'manual',
        draft: { kind: 'manual' },
      })
      return
    }
    if (next === 'manual') {
      setDraft({ ...draft, isRecurring: true, triggerMode: 'manual', draft: { kind: 'manual' } })
      return
    }
    setDraft({
      ...draft,
      isRecurring: true,
      triggerMode: 'scheduled',
      draft: draft.draft.kind === 'manual' ? createDefaultDraft() : draft.draft,
    })
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      variant="content"
      title="重复设置"
      bodyClassName="px-0 py-0"
      fitContent
      footer={
        <Button
          className="w-full"
          onClick={() => {
            onConfirm(draft)
            onClose()
          }}
        >
          确认
        </Button>
      }
    >
      <div className="mt-5 grid grid-cols-3 gap-2 px-4">
        <RadioPill
          label="不重复"
          selected={mode === 'none'}
          onClick={() => apply('none')}
          variant="soft"
          className="w-full"
        />
        <RadioPill
          label="手动触发"
          selected={mode === 'manual'}
          onClick={() => apply('manual')}
          icon={<UserRound size={14} />}
          variant="soft"
          className="w-full"
        />
        <RadioPill
          label="定时触发"
          selected={mode === 'scheduled'}
          onClick={() => apply('scheduled')}
          icon={<Clock size={14} />}
          variant="soft"
          className="w-full"
        />
      </div>

      <div className="mt-5 px-4">
        {mode === 'scheduled' ? (
          <RRuleFields
            draft={draft.draft}
            timeZone={timeZone}
            notice={untouched ? notice : undefined}
            onChange={(next) => setDraft({ ...draft, draft: next })}
          />
        ) : (
          <p className="py-6 text-center text-[14px] leading-6 text-[#8A9199]">
            {mode === 'manual'
              ? '不会自动创建，需要时在任务列表点「执行」。'
              : '只创建一次，不重复。'}
          </p>
        )}
      </div>
    </Modal>
  )
}

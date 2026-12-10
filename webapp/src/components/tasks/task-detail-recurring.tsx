/**
 * TaskDetailRecurring — 重复设置、时区与默认智能体。
 *
 * 待办任务可改重复规则 / 时区 / 默认智能体；进行中与已关闭只读展示。
 */
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  type RecurringFormState,
  recurringStateFromData,
} from '@/components/tasks/recurring-settings.js'
import { RepeatSheet } from '@/components/tasks/repeat-sheet'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { ActionRow, Separator } from '@/components/tasks/task-detail-rows.js'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { draftToRrule, draftToSummary, isDraftRepresentable } from '@/lib/rrule-draft'
import { describeRrule } from '@/lib/rrule-utils'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import {
  detectedDeviceTimeZone,
  deviceTimeZone,
  formatDateTimeInZone,
  timeZoneDisplayName,
} from '@/lib/timezone'
import type { AgentConfig } from '@/services/agent-store'
import { useTaskStore } from '@/services/task-store'

interface TaskDetailRecurringProps {
  task: TaskConfig
  agents: AgentConfig[]
  isPending: boolean
}

export function TaskDetailRecurring({ task, agents, isPending }: TaskDetailRecurringProps) {
  const [recurringState] = useState<RecurringFormState>(() => recurringStateFromData(task))
  // 任务时区：已有规则按任务的时区解释/显示；还没有规则的任务首次设置时用设备时区
  // （与保存口径一致，弹层的时区标注才不会说错）。
  const taskTimeZone =
    task.recurrenceRule === null ? deviceTimeZone() : task.timezone || deviceTimeZone()
  // 原始设备时区：取不到就是 null，不用带 UTC 兜底的 deviceTimeZone 判断（否则会把 UTC 当成用户时区）。
  const deviceTz = detectedDeviceTimeZone()
  // 时区行只对待办 + 有定时规则 + 本机时区已知且与任务不一致的任务出现；下面已有独立行，重复设置不再带后缀。
  const canChangeTimezone =
    isPending &&
    task.isRecurring &&
    task.recurrenceRule !== null &&
    deviceTz !== null &&
    task.timezone !== deviceTz
  // 可视化构造器表达不了的旧规则（YEARLY、带 BYHOUR 的外部规则）：行里显示真实描述，
  // 弹层给一句通用提示；确认即按新设置替换。
  const legacyRule =
    task.isRecurring && task.recurrenceRule !== null && !isDraftRepresentable(task.recurrenceRule)
  const [recurringTouched, setRecurringTouched] = useState(false)
  const [repeatOpen, setRepeatOpen] = useState(false)
  const [timezoneOpen, setTimezoneOpen] = useState(false)
  const [changingTimezone, setChangingTimezone] = useState(false)
  const [defaultAgentsOpen, setDefaultAgentsOpen] = useState(false)
  // 显式角色，不用数组下标：执行者 / 审查者各一个槽位；只存被设了角色的人。
  const [defaultAgentsDraft, setSeriesDraft] = useState<{
    executor: number | null
    reviewer: number | null
  }>(() => {
    const [executor = null, reviewer = null] = task.recurringAgentIds ?? []
    // 只有一个默认智能体时他兼审查者，两个角色都要显示出来。
    return { executor, reviewer: reviewer ?? executor }
  })
  const repeatSummary = !recurringState.isRecurring
    ? '不重复'
    : recurringState.triggerMode === 'manual'
      ? '手动触发'
      : `${
          legacyRule && !recurringTouched
            ? describeRrule(task.recurrenceRule, task.dtstart, 'short', taskTimeZone)
            : draftToSummary(recurringState.draft, 'short', taskTimeZone)
        }`
  // 时区弹层只描述已保存的规则，不受重复设置里未保存的草稿影响。
  const savedRepeatSummary = describeRrule(task.recurrenceRule, task.dtstart, 'short', taskTimeZone)
  const [submitting, setSubmitting] = useState(false)
  const updateTask = useTaskStore((state) => state.updateTask)

  // 重复设置：弹层里确认即保存，只提交重复相关字段。
  const saveRecurring = async (next: RecurringFormState) => {
    if (submitting) return
    if (next.isRecurring && defaultAgentsDraft.executor === null) {
      toast.error('请选择默认智能体')
      return
    }
    setSubmitting(true)
    try {
      const recurringAgentIds = [defaultAgentsDraft.executor, defaultAgentsDraft.reviewer].filter(
        (id, index, all): id is number => id !== null && all.indexOf(id) === index,
      )
      if (!next.isRecurring) {
        await updateTask(task.id, { isRecurring: false })
      } else if (next.triggerMode === 'manual') {
        await updateTask(task.id, {
          isRecurring: true,
          recurrenceRule: null,
          dtstart: null,
          recurringAgentIds,
        })
      } else {
        const { recurrenceRule, dtstart } = draftToRrule(next.draft, taskTimeZone)
        await updateTask(task.id, {
          isRecurring: true,
          recurrenceRule,
          dtstart,
          timezone: taskTimeZone,
          recurringAgentIds,
        })
      }
      setRecurringTouched(false)
      toast.success('已保存')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSubmitting(false)
    }
  }

  const handleTimezoneChange = async () => {
    if (!deviceTz) {
      toast.error('无法确定设备时区，请检查系统时区设置')
      return
    }
    setChangingTimezone(true)
    try {
      await updateTask(task.id, { timezone: deviceTz })
      setTimezoneOpen(false)
      toast.success('时区已修改')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setChangingTimezone(false)
    }
  }

  // 待办：和 团队 / 代码库 同一套行（执行 ActionRow），可点开重复设置弹层；
  // 进行中 / 已关闭：同样的字号与颜色，去掉箭头，只读。

  // 重复任务的默认智能体：待办显示「默认智能体」（下一轮派给谁），可点开 TaskAgentSheet 改；
  // 进行中 / 已关闭显示「本轮成员」，只读。
  const openSeries = () => {
    if (!isPending) return
    setSeriesDraft((prev) => {
      if (prev.executor !== null) return prev
      const [executor = null, reviewer = null] = task.recurringAgentIds ?? []
      return { executor, reviewer: reviewer ?? executor }
    })
    setDefaultAgentsOpen(true)
  }
  const applySeriesChange = (change: TaskAgentChange) => {
    setSeriesDraft((prev) => {
      if (change.action === 'assign_agent') {
        // 点名字：按顺序补空位（先执行者、再审查者），两个都有人时替换审查者。
        if (prev.executor === null) return { ...prev, executor: change.agentId }
        if (prev.executor === change.agentId || prev.reviewer === change.agentId) return prev
        return { ...prev, reviewer: change.agentId }
      }
      if (change.action === 'remove_agent') {
        return {
          executor: prev.executor === change.agentId ? null : prev.executor,
          reviewer: prev.reviewer === change.agentId ? null : prev.reviewer,
        }
      }
      if (change.action === 'assign_role') {
        const id = change.toAgentId
        if (id === null) return prev
        if (change.role === 'executor') {
          // 再点一次取消；一个人同时兼任时，取消执行者就把两个角色一起清掉。
          if (prev.executor === id)
            return { executor: null, reviewer: prev.reviewer === id ? null : prev.reviewer }
          return { executor: id, reviewer: prev.reviewer === id ? id : prev.reviewer }
        }
        // 一个人兼任时「审查者」就是他自己，不能再取消；两个人时取消即回到执行者兼任。
        if (prev.reviewer === id) return prev.executor === id ? prev : { ...prev, reviewer: null }
        return { ...prev, reviewer: id }
      }
      return prev
    })
  }
  const commitSeries = () => {
    if (!isPending) return
    setDefaultAgentsOpen(false)
  }
  const defaultAgentName = (id: number) => agents.find((a) => a.id === id)?.name ?? '智能体 ' + id
  // 系列模式：所有候选都展示角色按钮；角色只来自这两个槽位，候选本身不算成员。
  const defaultAgentsSnapshot = {
    id: task.id,
    status: 'open' as const,
    agentIds: [] as number[],
    pausedAgentIds: [] as number[],
    executorAgentId: defaultAgentsDraft.executor,
    reviewerAgentId: defaultAgentsDraft.reviewer,
  }
  // 待办：默认智能体跟「重复设置」同属表单，保存时一起生效；进行中 / 已关闭只读展示本轮成员。
  // 值只占一行：位置即角色，第一个是执行者、第二个是审查者，不再重复写角色名。
  const roleLine = (executor: number | null, reviewer: number | null): string => {
    // 空系列只说「未选择」；后果由下面的警示行讲，不在值里重复一遍。
    if (executor == null && reviewer == null) return '未选择'
    const ids = [executor, reviewer].filter(
      (id, index, all): id is number => id != null && all.indexOf(id) === index,
    )
    return ids.map(defaultAgentName).join(' / ')
  }
  const defaultExecRow = (
    <button
      type="button"
      onClick={openSeries}
      className="w-full px-4 py-3 text-left cursor-pointer transition-colors active:bg-muted/40"
    >
      <div className="flex items-center gap-3">
        <span className="shrink-0 text-[15px] leading-6 text-[#344054]">默认智能体</span>
        <span className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-right text-[15px] leading-6 text-[#344054]">
          {roleLine(defaultAgentsDraft.executor, defaultAgentsDraft.reviewer)}
        </span>
        <ChevronRight size={16} className="mt-1 shrink-0 text-muted-foreground" />
      </div>
    </button>
  )
  const showMembers = task.isRecurring || (task.recurringAgentIds ?? []).length > 0
  const membersRow = showMembers ? (
    <div className="px-4 py-3">
      <div className="flex items-center gap-3">
        <span className="shrink-0 text-[15px] leading-6 text-[#344054]">本轮成员</span>
        <span className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-right text-[15px] leading-6 text-[#344054]">
          {roleLine(task.executorAgentId ?? null, task.reviewerAgentId ?? null)}
        </span>
      </div>
    </div>
  ) : null

  const timezoneRow = canChangeTimezone ? (
    <ActionRow
      label="时区"
      value={`${timeZoneDisplayName(task.timezone)}（${task.timezone}）`}
      onClick={() => setTimezoneOpen(true)}
    />
  ) : null

  const repeatRow = isPending ? (
    <ActionRow label="重复设置" value={repeatSummary} onClick={() => setRepeatOpen(true)} />
  ) : task.isRecurring ? (
    <div className="px-4 py-3">
      <div className="flex min-h-[28px] items-center gap-3">
        <span className="shrink-0 text-[15px] text-[#344054]">重复设置</span>
        <span className="ml-auto min-w-0 truncate text-[15px] text-[#344054]">{repeatSummary}</span>
      </div>
      <div className="mt-1 space-y-0.5 text-[13px] leading-5 text-muted-foreground">
        <div>
          上次触发：
          {task.lastTriggeredAt ? formatDateTimeInZone(task.lastTriggeredAt, taskTimeZone) : '-'}
        </div>
        <div>
          下次触发：
          {task.nextRunAt ? formatDateTimeInZone(task.nextRunAt, taskTimeZone) : '-'}
        </div>
      </div>
    </div>
  ) : null

  return (
    <>
      {repeatRow}
      {isPending && timezoneRow && (
        <>
          <Separator />
          {timezoneRow}
        </>
      )}
      {isPending && recurringState.isRecurring && (
        <>
          <Separator />
          {defaultExecRow}
          {task.isRecurring && defaultAgentsDraft.executor === null && (
            <div className="px-4 pb-3 text-[13px] leading-5 text-amber-700">
              执行者已删除，重复任务已暂停；请重新选择默认智能体
            </div>
          )}
        </>
      )}
      {!isPending && membersRow && (
        <>
          <Separator />
          {membersRow}
        </>
      )}

      {/* 设备时区未知时不给入口，弹层只在已知目标时区时存在。 */}
      {deviceTz !== null && (
        <Modal
          open={timezoneOpen}
          onOpenChange={(next) => !next && setTimezoneOpen(false)}
          variant="confirm"
          busy={changingTimezone}
          title="任务时区"
          description={
            <div className="space-y-1">
              <div>
                当前：{timeZoneDisplayName(task.timezone)}（{task.timezone}）
              </div>
              <div>
                改为：{timeZoneDisplayName(deviceTz)}（{deviceTz}）
              </div>
              <div>规则钟点不变：{savedRepeatSummary}</div>
            </div>
          }
          footer={
            <>
              <Button
                variant="primary"
                size="lg"
                disabled={changingTimezone}
                onClick={() => void handleTimezoneChange()}
              >
                {changingTimezone ? '保存中…' : `改为${timeZoneDisplayName(deviceTz)}`}
              </Button>
              <Button
                variant="outline"
                size="lg"
                disabled={changingTimezone}
                onClick={() => setTimezoneOpen(false)}
              >
                取消
              </Button>
            </>
          }
        />
      )}
      <RepeatSheet
        open={repeatOpen}
        state={recurringState}
        timeZone={taskTimeZone}
        notice={legacyRule ? '当前规则无法在这里编辑，确认后按上面的设置重复。' : undefined}
        onClose={() => setRepeatOpen(false)}
        onConfirm={(next) => {
          // 弹层确认即保存，页面不再有底部大保存
          void saveRecurring(next)
        }}
      />
      <TaskAgentSheet
        open={defaultAgentsOpen}
        task={defaultAgentsSnapshot}
        agents={agents}
        pendingChanges={[]}
        mentionedAgentIds={[defaultAgentsDraft.executor, defaultAgentsDraft.reviewer].filter(
          (id): id is number => id !== null,
        )}
        onClose={() => setDefaultAgentsOpen(false)}
        mode="default-agents"
        onConfirm={commitSeries}
        onMention={(agentId) => applySeriesChange({ action: 'assign_agent', agentId })}
        onToggleChange={applySeriesChange}
        onToggleMentionedRole={(agentId, role) =>
          applySeriesChange({ action: 'assign_role', role, toAgentId: agentId })
        }
      />
    </>
  )
}

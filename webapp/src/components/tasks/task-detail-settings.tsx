/**
 * TaskDetailSettings — 任务详情页主体（/home/tasks/:id/edit）
 *
 * 按任务状态自适应：
 * - 待办（开放且无 Agent）：定义可编辑（标题 / 描述 / 代码库 / 重复任务），卡内「保存」。
 * - 进行中（开放且有 Agent）：标题可在编辑态修改；其余定义只读。
 * - 已关闭：全部只读（重新打开在任务对话输入栏）。
 * 操作区（负责人 / 关注 / 置顶 / 父任务）与危险区在定义卡之外；任务记录在页脚。
 */
import { Check, ChevronRight, Copy, Info, Pencil, Undo2 } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { ImageAnnotation } from '@/components/tasks/image-annotation.js'
import {
  type RecurringFormState,
  recurringStateFromData,
} from '@/components/tasks/recurring-settings.js'
import { RepeatSheet } from '@/components/tasks/repeat-sheet'
import { SetParentPicker } from '@/components/tasks/set-parent-picker.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'
import { TaskIdentifierLine } from '@/components/tasks/task-identifier-line.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { selectOwnerCandidates, TaskOwnerSheet } from '@/components/tasks/task-owner-sheet.js'
import { useInlineImageAnnotation } from '@/components/tasks/use-inline-image-annotation.js'
import { TextEditDialog } from '@/components/text-edit-dialog.js'
import { Button, FormCard } from '@/components/ui'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReferenceFor } from '@/lib/display-labels'
import { isRepoSelectable } from '@/lib/repo-source.js'
import { draftToRrule, draftToSummary, isDraftRepresentable } from '@/lib/rrule-draft'
import { describeRrule } from '@/lib/rrule-utils'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { type TaskActivityCounts, taskLifecycle } from '@/lib/task-state'
import {
  detectedDeviceTimeZone,
  deviceTimeZone,
  formatDateTimeInZone,
  timeZoneDisplayName,
} from '@/lib/timezone'
import { cn } from '@/lib/utils'
import type { AgentConfig } from '@/services/agent-store'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import type { TeamConfig } from '@/services/team-store.js'
import { useUserStore } from '@/services/user-store'
import { formatDateTime } from '@/utils/time-format'

interface TaskDetailSettingsProps {
  task: TaskConfig
  repoName?: string | null
  repos: RepoConfig[]
  teams: TeamConfig[]
  agents: AgentConfig[]
  /** 代码库是否可更换（仅「从未开始」）；由页面按会话事实计算。 */
  repoEditable: boolean
  /** 会话状态加载中，代码库行不可点。 */
  repoLoading: boolean
  /** 代码库只读原因；展示为 ⓘ，点击 toast。 */
  repoLockReason?: string
  /** 评论 / 事件计数；事件未加载完成时为 null。 */
  activity: TaskActivityCounts | null
}

export function TaskDetailSettings({
  task,
  repoName,
  repos,
  teams,
  agents,
  repoEditable,
  repoLoading,
  repoLockReason,
  activity,
}: TaskDetailSettingsProps) {
  const lifecycle = taskLifecycle(task)
  const isClosed = lifecycle === 'closed'
  const isRunning = lifecycle === 'running'
  const isPending = lifecycle === 'pending'

  const [description, setDescription] = useState(task.description ?? '')
  const [teamId, setTeamId] = useState<number>(task.teamId)
  const [repoId, setRepoId] = useState<number | null>(task.repoId)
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
  const [isUploading, setIsUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [titleDialogOpen, setTitleDialogOpen] = useState(false)
  const [descriptionOpen, setDescriptionOpen] = useState(false)
  const [descriptionDraft, setDescriptionDraft] = useState('')
  const [descriptionSaving, setDescriptionSaving] = useState(false)
  const [descriptionDiscardOpen, setDescriptionDiscardOpen] = useState(false)
  const [previewTarget, setPreviewTarget] = useState<AttachmentPreviewTarget | null>(null)
  const descriptionEditorRef = useRef<TaskMessageEditorRef>(null)
  const {
    annotation,
    strokes: annotationStrokes,
    setStrokes: setAnnotationStrokes,
    saving: annotationSaving,
    annotationRef,
    open: openAnnotation,
    cancel: cancelAnnotation,
    done: handleAnnotationDone,
  } = useInlineImageAnnotation(descriptionEditorRef)
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [repoPickerMode, setRepoPickerMode] = useState<'placement' | 'team'>('team')
  const [changingPlacement, setChangingPlacement] = useState(false)

  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false)
  const [parentPickerOpen, setParentPickerOpen] = useState(false)
  const [moveConfirmOpen, setMoveConfirmOpen] = useState(false)
  const [permanentCloseConfirmOpen, setPermanentCloseConfirmOpen] = useState(false)

  const [pendingOwner, setPendingOwner] = useState(false)
  const [pendingWatching, setPendingWatching] = useState(false)
  const [pendingPinned, setPendingPinned] = useState(false)
  const [pendingMoving, setPendingMoving] = useState(false)
  const [pendingClose, setPendingClose] = useState(false)

  const users = useUserStore((state) => state.users)
  const getUser = useUserStore((state) => state.getUser)
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const { copy, copied } = useClipboard()
  const sourceKey = task.externalSourceKey ?? null
  const sourceIsHttp =
    sourceKey !== null && (sourceKey.startsWith('http://') || sourceKey.startsWith('https://'))

  const setOwner = useTaskStore((state) => state.setOwner)
  const setWatching = useTaskStore((state) => state.setWatching)
  const setPinned = useTaskStore((state) => state.setPinned)
  const updateTask = useTaskStore((state) => state.updateTask)
  const closeTask = useTaskStore((state) => state.closeTask)
  const addComment = useTaskStore((state) => state.addComment)
  const fetchSessions = useSessionStore((state) => state.fetchSessions)

  const ownerCandidates = selectOwnerCandidates(users, task.teamMemberIds, task.ownerUserId ?? null)
  const owner = task.ownerUserId != null ? (getUser(task.ownerUserId) ?? null) : null
  const ownerName = owner
    ? owner.id === currentUserId
      ? `${owner.displayName}（我）`
      : owner.displayName
    : '未指派'
  const ownerAccessDenied = task.ownerAccessDenied === true
  const ownerDisplay = ownerAccessDenied ? `${ownerName} · 已失权` : ownerName
  const parentName =
    task.parentTaskId === null ? '未设置' : (task.parentTitle ?? `#${task.parentTaskId}`)
  const selectedRepoName =
    repos.find((item) => item.id === repoId)?.name ?? (repoId === task.repoId ? repoName : null)
  const repoValue = repoId === null ? '未选择' : selectedRepoName?.trim() || '未知代码库'
  const activityText = activity
    ? `${activity.comments} 条评论 · ${activity.events} 个事件`
    : '— 条评论 · — 个事件'
  const showMoveToPending = isRunning
  const showDanger = !isClosed && (showMoveToPending || task.isRecurring)

  const handleCopy = () => {
    void copy(`[${formatTaskReferenceFor(task, repoName)}](mention://task/${task.id})`)
  }

  const teamName = teams.find((item) => item.id === teamId)?.name ?? '未知团队'

  // 换团队：团队做分组、组内是库；点哪个团队的库，团队就跟着变（团队由库推导）。
  const openTeamPicker = () => {
    setRepoPickerMode('placement')
    setRepoPickerOpen(true)
  }

  // 换库：只在当前团队里选。
  const openRepoPicker = () => {
    setRepoPickerMode('team')
    setRepoPickerOpen(true)
  }

  // 确认提交：成功返回 null 并关闭选择器；失败返回错误文案，留在选择器里可重试。
  const applyPlacement = async (nextRepoId: number): Promise<string | null> => {
    if (changingPlacement) return null
    const next = repos.find((repo) => repo.id === nextRepoId)
    if (!next) return '代码库已不可用，请刷新后重试'
    if (next.teamId === teamId && next.id === repoId) {
      setRepoPickerOpen(false)
      return null
    }
    setChangingPlacement(true)
    try {
      await updateTask(task.id, { teamId: next.teamId, repoId: next.id })
      setTeamId(next.teamId)
      setRepoId(next.id)
      setRepoPickerOpen(false)
      toast.success(next.teamId === teamId ? '已更换代码库' : '已更换团队与代码库')
      return null
    } catch (error) {
      return errorText(error)
    } finally {
      setChangingPlacement(false)
    }
  }

  // 两个入口的候选：换团队列全部可选库（按团队分组），换库只列当前团队。
  // 只列可选的库：当前库已归档时不在候选里（卡片行仍显示它），此时列表为空、保存禁用。
  const pickerRepos = repos.filter(
    (repo) => (repoPickerMode === 'placement' || repo.teamId === teamId) && isRepoSelectable(repo),
  )

  const handleSetOwner = async (userId: number | null) => {
    setPendingOwner(true)
    try {
      await setOwner(task.id, userId)
      setOwnerPickerOpen(false)
    } catch {
      toast.error('设置负责人失败')
    } finally {
      setPendingOwner(false)
    }
  }

  const handleWatchingChange = async (enabled: boolean) => {
    setPendingWatching(true)
    try {
      await setWatching(task.id, enabled)
    } catch {
      toast.error('更新关注状态失败')
    } finally {
      setPendingWatching(false)
    }
  }

  const handlePinnedChange = async (pinned: boolean) => {
    setPendingPinned(true)
    try {
      await setPinned(task.id, pinned)
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setPendingPinned(false)
    }
  }

  const handleMoveToPending = async () => {
    const allIds = [...task.agentIds, ...task.pausedAgentIds]
    if (allIds.length === 0) {
      toast.info('没有需要移除的智能体')
      return
    }
    setPendingMoving(true)
    try {
      const result = await addComment({
        taskId: task.id,
        content: '',
        agentChanges: allIds.map((agentId) => ({ action: 'remove_agent' as const, agentId })),
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      await fetchSessions(task.id)
      setMoveConfirmOpen(false)
    } finally {
      setPendingMoving(false)
    }
  }

  const handlePermanentClose = async () => {
    setPendingClose(true)
    try {
      await closeTask(task.id, true)
      setPermanentCloseConfirmOpen(false)
      toast.success('已永久关闭')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setPendingClose(false)
    }
  }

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
  // 描述在独立整页层里编辑：关闭时未保存就确认，不做草稿。
  const requestDescriptionClose = () => {
    if (descriptionSaving) return
    if (descriptionDraft.trim() === description.trim()) {
      setDescriptionOpen(false)
      return
    }
    setDescriptionDiscardOpen(true)
  }

  const handleDescriptionSave = async () => {
    if (descriptionSaving || isUploading) return
    setDescriptionSaving(true)
    try {
      const next = descriptionDraft.trim()
      await updateTask(task.id, { description: next || undefined })
      setDescription(next)
      setDescriptionOpen(false)
      toast.success('保存成功')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setDescriptionSaving(false)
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

  const handleTitleSave = async (value: string): Promise<string | null> => {
    const next = value.trim()
    if (!next || next === task.title) return null
    try {
      await updateTask(task.id, { title: next })
      toast.success('保存成功')
      return null
    } catch (error) {
      return errorText(error)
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
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-auto bg-muted/30 pb-6">
        {/* 定义卡 */}
        <FormCard className="mt-4">
          {isPending ? (
            <>
              <div className="px-4 py-3.5">
                <div className="flex items-start justify-between gap-3">
                  <h2 className="line-clamp-2 min-w-0 text-[17px] font-semibold leading-6 text-[#101828]">
                    {task.title}
                  </h2>
                  <button
                    type="button"
                    onClick={() => setTitleDialogOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1 pt-0.5 text-[12px] font-semibold text-primary active:opacity-70"
                  >
                    <Pencil size={13} />
                    编辑
                  </button>
                </div>
                <TaskIdentifierLine
                  task={task}
                  repoName={repoName}
                  copied={copied}
                  onCopy={handleCopy}
                  className="mt-2"
                />
              </div>
              <Separator />
              <div className="px-4 py-3.5">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[13px] text-muted-foreground">描述</span>
                  <button
                    type="button"
                    onClick={() => {
                      setDescriptionDraft(description)
                      setDescriptionOpen(true)
                    }}
                    className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-primary active:opacity-70"
                  >
                    <Pencil size={13} />
                    编辑
                  </button>
                </div>
                <div className="max-h-[40vh] overflow-y-auto">
                  {description ? (
                    <MarkdownRenderer
                      content={description}
                      className="text-[15px] leading-relaxed"
                      readonly
                      enableImagePreview
                      onPreviewRequest={setPreviewTarget}
                    />
                  ) : (
                    <span className="text-[15px] text-[#101828]">—</span>
                  )}
                </div>
              </div>
              <Separator />
              {repoEditable ? (
                <>
                  <ActionRow label="团队" value={teamName} onClick={openTeamPicker} />
                  <Separator />
                  <ActionRow label="代码库" value={repoValue} onClick={openRepoPicker} />
                </>
              ) : (
                <>
                  <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
                    <span className="shrink-0 text-[15px] text-[#344054]">团队</span>
                    <span className="ml-auto text-[15px] text-[#344054]">{teamName}</span>
                  </div>
                  <Separator />
                  <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
                    <span className="shrink-0 text-[15px] text-[#344054]">代码库</span>
                    <span className="ml-auto flex min-w-0 items-center gap-1">
                      <span className="text-scroll text-[15px] text-[#344054]">
                        {repoLoading ? '加载中…' : repoValue}
                      </span>
                      {!repoLoading && repoLockReason && (
                        <InfoButton text={repoLockReason} label="代码库不可更换说明" />
                      )}
                    </span>
                  </div>
                </>
              )}
              <Separator />
              {repeatRow}
              {timezoneRow && (
                <>
                  <Separator />
                  {timezoneRow}
                </>
              )}
              {recurringState.isRecurring && (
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
            </>
          ) : (
            <>
              <div className="px-4 py-3.5">
                <div className="flex items-start justify-between gap-3">
                  <h2 className="line-clamp-2 min-w-0 text-[17px] font-semibold leading-6 text-[#101828]">
                    {task.title}
                  </h2>
                  {!isClosed && (
                    <button
                      type="button"
                      onClick={() => setTitleDialogOpen(true)}
                      className="inline-flex shrink-0 items-center gap-1 pt-0.5 text-[12px] font-semibold text-primary active:opacity-70"
                    >
                      <Pencil size={13} />
                      编辑
                    </button>
                  )}
                </div>
                <TaskIdentifierLine
                  task={task}
                  repoName={repoName}
                  copied={copied}
                  onCopy={handleCopy}
                  className="mt-2"
                />
              </div>
              <Separator />
              <div className="px-4 py-3.5">
                <div className="max-h-[40vh] overflow-y-auto">
                  {task.description ? (
                    <MarkdownRenderer
                      content={task.description}
                      className="text-[15px] leading-relaxed"
                      readonly
                      enableImagePreview
                      onPreviewRequest={setPreviewTarget}
                    />
                  ) : (
                    <span className="text-[15px] text-[#101828]">—</span>
                  )}
                </div>
              </div>
              <Separator />
              {repeatRow}
              {membersRow && (
                <>
                  <Separator />
                  {membersRow}
                </>
              )}
            </>
          )}
        </FormCard>

        {/* 任务凭证：独立卡片，卡内动作即时生效，位于定义卡与操作卡之间。
            POC（v63 §5.3）：所有状态都显示，待办也可管理——卡里就是全部授权，不再隐藏。 */}
        <TaskCredentialCard
          taskId={task.id}
          teamId={task.teamId}
          closed={isClosed}
          canEdit={!isClosed}
          canAdd={!isClosed}
        />

        {/* 操作卡：负责人 → 关注动态 → 置顶 → 父任务 */}
        <FormCard className="mt-5">
          {isClosed ? (
            <>
              <LabelValue label="负责人" value={ownerDisplay} warn={ownerAccessDenied} />
              <Separator />
              <ToggleRow label="关注动态">
                <FollowButton
                  watching={task.watching === true}
                  disabled={pendingWatching}
                  onToggle={() => void handleWatchingChange(!(task.watching === true))}
                />
              </ToggleRow>
              <Separator />
              <ToggleRow label="置顶">
                <PinButton
                  pinned={task.pinnedAt != null}
                  disabled={pendingPinned}
                  onToggle={() => void handlePinnedChange(task.pinnedAt == null)}
                />
              </ToggleRow>
              <Separator />
              <LabelValue label="父任务" value={parentName} />
            </>
          ) : (
            <>
              <ActionRow
                label="负责人"
                value={ownerDisplay}
                warn={ownerAccessDenied}
                onClick={() => {
                  if (task.repoId !== null)
                    void useRepoStore
                      .getState()
                      .fetchRepo(task.repoId)
                      .catch(() => undefined)
                  setOwnerPickerOpen(true)
                }}
              />
              <Separator />
              <ToggleRow label="关注动态">
                <FollowButton
                  watching={task.watching === true}
                  disabled={pendingWatching}
                  onToggle={() => void handleWatchingChange(!(task.watching === true))}
                />
              </ToggleRow>
              <Separator />
              <ToggleRow label="置顶">
                <PinButton
                  pinned={task.pinnedAt != null}
                  disabled={pendingPinned}
                  onToggle={() => void handlePinnedChange(task.pinnedAt == null)}
                />
              </ToggleRow>
              <Separator />
              <ActionRow
                label="父任务"
                value={parentName}
                onClick={() => setParentPickerOpen(true)}
              />
            </>
          )}
        </FormCard>

        {/* 任务记录 */}
        <FormCard className="mt-5">
          {sourceKey !== null && (
            <>
              <LabelValue
                label="来源"
                value={
                  sourceIsHttp ? (
                    <a href={sourceKey} target="_blank" rel="noreferrer" className="text-primary">
                      {sourceKey}
                    </a>
                  ) : (
                    <span className="font-mono">{sourceKey}</span>
                  )
                }
                action={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="复制来源"
                    onClick={() => void copy(sourceKey)}
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                  </Button>
                }
              />
              <Separator />
            </>
          )}
          <LabelValue label="评论 / 事件" value={activityText} />
          <Separator />
          <LabelValue label="创建于" value={formatDateTime(task.createdAt)} />
          <Separator />
          <LabelValue label="更新于" value={formatDateTime(task.updatedAt)} />
        </FormCard>

        {/* 危险区（页面最后） */}
        {showDanger && (
          <div className="mt-5">
            <div className="px-4 pb-2 text-[13px] font-semibold text-[#667085]">危险区</div>
            <FormCard>
              {showMoveToPending && (
                <DangerRow label="移至待办" onClick={() => setMoveConfirmOpen(true)} />
              )}
              {showMoveToPending && task.isRecurring && <Separator />}
              {task.isRecurring && (
                <DangerRow
                  label={pendingClose ? '关闭中…' : '永久关闭'}
                  onClick={() => setPermanentCloseConfirmOpen(true)}
                  disabled={pendingClose}
                />
              )}
            </FormCard>
          </div>
        )}
      </div>

      <TaskOwnerSheet
        visible={ownerPickerOpen}
        owner={owner}
        candidates={ownerCandidates}
        currentUserId={currentUserId}
        canClear={!isRunning}
        ownerAccessDenied={ownerAccessDenied}
        submitting={pendingOwner}
        onSelect={(userId) => void handleSetOwner(userId)}
        onClear={() => void handleSetOwner(null)}
        onClose={() => setOwnerPickerOpen(false)}
      />

      <TextEditDialog
        open={titleDialogOpen}
        onOpenChange={setTitleDialogOpen}
        title="编辑任务标题"
        label="标题"
        value={task.title}
        onSave={handleTitleSave}
      />

      <SetParentPicker
        open={parentPickerOpen}
        onClose={() => setParentPickerOpen(false)}
        task={task}
      />

      <Modal
        open={permanentCloseConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !pendingClose) setPermanentCloseConfirmOpen(false)
        }}
        variant="confirm"
        busy={pendingClose}
        title="永久关闭"
        description="关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，不再生成下一个重复任务。"
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              disabled={pendingClose}
              onClick={() => void handlePermanentClose()}
            >
              {pendingClose ? '关闭中…' : '永久关闭'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={pendingClose}
              onClick={() => setPermanentCloseConfirmOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />

      <Modal
        open={moveConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !pendingMoving) setMoveConfirmOpen(false)
        }}
        variant="confirm"
        busy={pendingMoving}
        title="移至待办"
        description="将移除全部智能体，任务回到待办；已产生的会话保留。"
        footer={
          <>
            <Button
              variant="primary"
              size="lg"
              disabled={pendingMoving}
              onClick={() => void handleMoveToPending()}
            >
              {pendingMoving ? '处理中…' : '确认移至待办'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={pendingMoving}
              onClick={() => setMoveConfirmOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />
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

      <FullscreenSheet
        open={descriptionOpen}
        onClose={requestDescriptionClose}
        title="编辑描述"
        contentWidth="readable"
        closeDisabled={descriptionSaving}
        bodyClassName="flex min-h-0 flex-1 flex-col px-4 pb-2 pt-2"
        footer={
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="w-full"
            disabled={descriptionSaving}
            onClick={() => void handleDescriptionSave()}
          >
            {descriptionSaving ? '保存中…' : '保存'}
          </Button>
        }
      >
        <TaskMessageEditor
          ref={descriptionEditorRef}
          taskId={task.id}
          text={descriptionDraft}
          onTextChange={setDescriptionDraft}
          placeholder="详细描述你的任务..."
          allowedCategories={['repo']}
          repoId={repoId ?? undefined}
          teamId={teamId}
          onUploadingChange={setIsUploading}
          uploadCacheKey={`edit:${task.id}`}
          onInlineImageAnnotate={(item) =>
            openAnnotation({ ...item, pending: false, created: false })
          }
          fillHeight
        />
      </FullscreenSheet>

      <AttachmentPreviewDialog target={previewTarget} onClose={() => setPreviewTarget(null)} />

      {annotation && (
        <div className="fixed inset-0 z-[70] bg-white">
          <div className="absolute inset-x-0 top-0 bottom-[64px]">
            <ImageAnnotation
              ref={annotationRef}
              src={annotation.src}
              title={annotation.name || '图片'}
              onClose={cancelAnnotation}
              onStrokeCountChange={setAnnotationStrokes}
            />
          </div>
          <div
            className="absolute inset-x-0 bottom-0 flex h-16 items-center justify-between gap-3 border-t border-border bg-white px-4"
            style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}
          >
            {annotationStrokes === 0 ? (
              <span className="min-w-0 flex-1 truncate text-[14px] text-muted-foreground">
                拖动标注，双指缩放移动
              </span>
            ) : (
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setAnnotationStrokes(annotationRef.current?.undo() ?? 0)}
                disabled={annotationSaving}
                className="flex min-h-8 shrink-0 items-center gap-1.5 text-[15px] text-[#333] disabled:opacity-40"
              >
                <Undo2 size={18} />
                撤销
              </button>
            )}
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void handleAnnotationDone()}
              disabled={annotationSaving}
              className="shrink-0 rounded-full bg-[#1976d2] px-4 py-2 text-[15px] font-medium text-white disabled:opacity-60"
            >
              {annotationSaving ? '保存中…' : '完成'}
            </button>
          </div>
        </div>
      )}

      <RepoPicker
        visible={repoPickerOpen}
        title={repoPickerMode === 'placement' ? '选择团队与代码库' : '选择代码库'}
        repos={pickerRepos}
        teamId={teamId}
        groupByTeam={repoPickerMode === 'placement'}
        currentLast={repoPickerMode === 'placement'}
        disabledId={repoId}
        showCurrent
        currentFirst={repoPickerMode === 'team'}
        emptyText={
          repoLoading
            ? '加载中…'
            : repoPickerMode === 'placement'
              ? '还没有可用的代码库。先到代码库页添加或恢复，再回来更换。'
              : '这个团队还没有可用的代码库。先到代码库页添加或恢复，再回来更换。'
        }
        confirmMode
        onConfirm={applyPlacement}
        onClose={() => setRepoPickerOpen(false)}
      />

      <Modal
        open={descriptionDiscardOpen}
        onOpenChange={(next) => !next && setDescriptionDiscardOpen(false)}
        variant="confirm"
        title="放弃修改？"
        description="修改还没保存，放弃后无法恢复。"
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => {
                setDescriptionDiscardOpen(false)
                setDescriptionOpen(false)
              }}
            >
              放弃修改
            </Button>
            <Button variant="outline" size="lg" onClick={() => setDescriptionDiscardOpen(false)}>
              继续编辑
            </Button>
          </>
        }
      />
    </div>
  )
}

function Separator() {
  return <div className="h-px bg-border mx-4" />
}

function LabelValue({
  label,
  value,
  warn,
  action,
}: {
  label: string
  value: ReactNode
  warn?: boolean
  action?: ReactNode
}) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-[15px] text-[#344054]">{label}</span>
      <span
        className={cn(
          'ml-auto min-w-0 text-scroll text-[15px]',
          warn ? 'text-amber-700' : 'text-[#344054]',
        )}
      >
        {value}
      </span>
      {action !== undefined && <span className="shrink-0">{action}</span>}
    </div>
  )
}

function ActionRow({
  label,
  value,
  onClick,
  disabled,
  warn,
}: {
  label: string
  value: ReactNode
  onClick: () => void
  disabled?: boolean
  warn?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition-colors active:bg-muted/40 disabled:opacity-50"
    >
      <span className="shrink-0 text-[15px] text-[#344054]">{label}</span>
      <span className="ml-auto flex min-w-0 items-center gap-1">
        <span className={cn('truncate text-[15px]', warn ? 'text-amber-700' : 'text-[#344054]')}>
          {value}
        </span>
        <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
      </span>
    </button>
  )
}

function ToggleRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-[15px] text-[#344054]">{label}</span>
      <span className="ml-auto">{children}</span>
    </div>
  )
}

function DangerRow({
  label,
  onClick,
  disabled,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-[52px] w-full items-center px-4 py-3 text-left text-[15px] font-medium text-red-600 transition-colors active:bg-red-50/60 disabled:opacity-50"
    >
      {label}
    </button>
  )
}

function InfoButton({ text, label }: { text: string; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={() => toast(text)}
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground active:bg-muted"
    >
      <Info size={15} />
    </button>
  )
}

function FollowButton({
  watching,
  disabled,
  onToggle,
}: {
  watching: boolean
  disabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-label="关注动态"
      aria-pressed={watching}
      onClick={onToggle}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[14px] font-semibold transition-colors disabled:opacity-50',
        watching
          ? 'bg-primary/10 text-primary'
          : 'border border-border bg-background text-foreground',
      )}
    >
      {watching && <Check size={12} />}
      {watching ? '已关注' : '关注'}
    </button>
  )
}

function PinButton({
  pinned,
  disabled,
  onToggle,
}: {
  pinned: boolean
  disabled: boolean
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      aria-label="置顶"
      aria-pressed={pinned}
      onClick={onToggle}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-3.5 py-1.5 text-[14px] font-semibold transition-colors disabled:opacity-50',
        pinned
          ? 'bg-primary/10 text-primary'
          : 'border border-border bg-background text-foreground',
      )}
    >
      {pinned ? '已置顶' : '置顶'}
    </button>
  )
}

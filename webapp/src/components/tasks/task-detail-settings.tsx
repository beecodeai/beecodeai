/**
 * TaskDetailSettings — 任务详情页主体（/home/tasks/:id/edit）
 *
 * 按任务状态自适应：
 * - 待办（开放且无 Agent）：定义可编辑（标题 / 描述 / 代码库 / 重复任务），卡内「保存」。
 * - 进行中（开放且有 Agent）：标题可在编辑态修改；其余定义只读。
 * - 已关闭：全部只读（重新打开在任务对话输入栏）。
 * 操作区（负责人 / 关注 / 置顶 / 父任务）与危险区在定义卡之外；任务记录在页脚。
 */
import { Check, ChevronRight, Copy, Info, Pencil, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import {
  type RecurringFormState,
  recurringStateFromData,
} from '@/components/tasks/recurring-settings.js'
import { RepeatSheet } from '@/components/tasks/repeat-sheet'
import { SetParentPicker } from '@/components/tasks/set-parent-picker.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'
import { TaskIdentifierLine } from '@/components/tasks/task-identifier-line.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import { selectOwnerCandidates, TaskOwnerSheet } from '@/components/tasks/task-owner-sheet.js'
import { TitleField } from '@/components/tasks/title-field.js'
import { TeamPicker } from '@/components/team-picker.js'
import { TextEditDialog } from '@/components/text-edit-dialog.js'
import { Button, FormCard } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReferenceFor } from '@/lib/display-labels'
import { isRepoArchived, isRepoSelectable } from '@/lib/repo-source.js'
import { draftToRrule, draftToSummary } from '@/lib/rrule-draft'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { type TaskActivityCounts, taskLifecycle } from '@/lib/task-state'
import { cn } from '@/lib/utils'
import type { AgentConfig } from '@/services/agent-store'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import type { TaskDraftAttachment } from '@/services/task-draft-store'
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
  /** 代码库列表加载中；未加载完不能把 0 库当空态。 */
  reposLoading: boolean
  /** 代码库只读原因；展示为 ⓘ，点击 toast。 */
  repoLockReason?: string
  /** 评论 / 事件计数；事件未加载完成时为 null。 */
  activity: TaskActivityCounts | null
  /** 本页发起「永久关闭」时置为 true，关闭失败置回 false；用于抑制通用状态提示。 */
  onPermanentCloseChange?: (active: boolean) => void
}

export function TaskDetailSettings({
  task,
  repoName,
  repos,
  teams,
  agents,
  repoEditable,
  repoLoading,
  reposLoading,
  repoLockReason,
  activity,
  onPermanentCloseChange,
}: TaskDetailSettingsProps) {
  const lifecycle = taskLifecycle(task)
  const isClosed = lifecycle === 'closed'
  const isRunning = lifecycle === 'running'
  const isPending = lifecycle === 'pending'

  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description ?? '')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const [teamId, setTeamId] = useState<number>(task.teamId)
  const [repoId, setRepoId] = useState<number | null>(task.repoId)
  const [recurringState, setRecurringState] = useState<RecurringFormState>(() =>
    recurringStateFromData(task),
  )
  const [repeatOpen, setRepeatOpen] = useState(false)
  const [defaultAgentsOpen, setSeriesOpen] = useState(false)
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
      : draftToSummary(recurringState.draft)
  const [isUploading, setIsUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [agentChanges, setAgentChanges] = useState<TaskAgentChange[]>([])
  const [memberOpen, setMemberOpen] = useState(false)
  const mentionedAgentIds = (() => {
    const ids = new Set<number>()
    for (const match of description.matchAll(/\]\(mention:\/\/agent\/(\d+)\)/g))
      ids.add(Number(match[1]))
    return [...ids]
  })()

  const [titleDialogOpen, setTitleDialogOpen] = useState(false)

  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [teamPickerOpen, setTeamPickerOpen] = useState(false)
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
  // 候选 = 可用来「更换目标」的库；任务当前所在的库即使已归档也要照常显示、可保存。
  const teamRepos = repos.filter((repo) => repo.teamId === teamId && isRepoSelectable(repo))
  const showRepoRow = repoId !== null || teamRepos.length > 0
  const noSelectableRepoText =
    repos.some((repo) => repo.teamId === teamId && !isRepoArchived(repo)) && teamRepos.length === 0
      ? '代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理。'
      : '该团队没有可用的代码库。请先在代码库页添加或恢复，再回来选择。'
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

  const handleTeamChange = (nextTeamId: number) => {
    setTeamId(nextTeamId)
    if (
      repoId !== null &&
      !repos.some((repo) => repo.id === repoId && repo.teamId === nextTeamId)
    ) {
      setRepoId(null)
    }
  }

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
    onPermanentCloseChange?.(true)
    try {
      await closeTask(task.id, true)
      setPermanentCloseConfirmOpen(false)
      toast.success('已永久关闭')
    } catch (error) {
      onPermanentCloseChange?.(false)
      toast.error(errorText(error))
    } finally {
      setPendingClose(false)
    }
  }

  const handleSave = async () => {
    if (submitting || isUploading) return
    if (repoId === null || reposLoading) {
      toast.error('请选择代码库')
      return
    }
    if (!title.trim()) {
      toast.error('请填写任务标题')
      return
    }
    if (recurringState.isRecurring && defaultAgentsDraft.executor === null) {
      toast.error('请选择默认智能体')
      return
    }
    setSubmitting(true)
    try {
      const attachmentMd = getAttachmentMarkdown(
        attachments
          .filter((att) => att.status === 'ready')
          .map((att) => ({
            contentRef: att.contentRef,
            name: att.name,
            previewUrl: att.previewData,
            type: att.type,
          })),
      )
      const fullDescription =
        [description.trim(), attachmentMd].filter(Boolean).join('\n\n') || undefined
      const teamPatch = teamId !== task.teamId ? { teamId } : {}
      const repoPatch = repoId !== task.repoId ? { repoId } : {}
      // 任务凭证卡即时生效，不再随定义卡保存；task/update 也不再接收 credentialIds。
      const base = { title: title.trim(), description: fullDescription }
      const recurringAgentIds = [defaultAgentsDraft.executor, defaultAgentsDraft.reviewer].filter(
        (id, index, all): id is number => id !== null && all.indexOf(id) === index,
      )
      if (!recurringState.isRecurring) {
        await updateTask(task.id, {
          ...base,
          isRecurring: false,
          ...teamPatch,
          ...repoPatch,
        })
      } else if (recurringState.triggerMode === 'manual') {
        await updateTask(task.id, {
          ...base,
          isRecurring: true,
          recurrenceRule: null,
          dtstart: null,
          recurringAgentIds,
          ...teamPatch,
          ...repoPatch,
        })
      } else {
        const { recurrenceRule, dtstart } = draftToRrule(recurringState.draft)
        await updateTask(task.id, {
          ...base,
          isRecurring: true,
          recurrenceRule,
          dtstart,
          recurringAgentIds,
          ...teamPatch,
          ...repoPatch,
        })
      }
      setAttachments([])
      toast.success('保存成功')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSubmitting(false)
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
    setSeriesOpen(true)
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
    setSeriesOpen(false)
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

  const repeatRow = isPending ? (
    <ActionRow label="重复设置" value={repeatSummary} onClick={() => setRepeatOpen(true)} />
  ) : task.isRecurring ? (
    <div className="px-4 py-3">
      <div className="flex min-h-[28px] items-center gap-3">
        <span className="shrink-0 text-[15px] text-[#344054]">重复设置</span>
        <span className="ml-auto min-w-0 truncate text-[15px] text-[#344054]">{repeatSummary}</span>
      </div>
      <div className="mt-1 space-y-0.5 text-[13px] leading-5 text-muted-foreground">
        <div>上次触发：{task.lastTriggeredAt ? formatDateTime(task.lastTriggeredAt) : '-'}</div>
        <div>下次触发：{task.nextRunAt ? formatDateTime(task.nextRunAt) : '-'}</div>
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
              <TitleField
                value={title}
                onChange={setTitle}
                below={
                  <TaskIdentifierLine
                    task={task}
                    repoName={repoName}
                    copied={copied}
                    onCopy={handleCopy}
                  />
                }
              />
              <Separator />
              <div className="px-4 py-3.5">
                <div className="mb-1 text-[13px] text-muted-foreground">描述</div>
                <TaskMessageEditor
                  taskId={task.id}
                  text={description}
                  onTextChange={setDescription}
                  placeholder="详细描述你的任务..."
                  attachments={attachments}
                  onAttachmentsChange={setAttachments}
                  disabled={submitting}
                  allowedCategories={['repo']}
                  repoId={repoId ?? undefined}
                  teamId={teamId}
                  onUploadingChange={setIsUploading}
                  blockOnFailedUpload
                  belowAttachments={
                    agentChanges.length > 0 ? (
                      <div className="flex items-center gap-2 overflow-x-auto pt-2">
                        {agentChanges.map((change) => {
                          if (change.action !== 'assign_role') return null
                          const name =
                            agents.find((item) => item.id === change.toAgentId)?.name ?? '智能体'
                          const label = `${name} 设为${change.role === 'executor' ? '执行者' : '审查者'}`
                          return (
                            <div
                              key={`${change.action}-${change.role}-${change.toAgentId}`}
                              className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F5] py-1 pl-2.5 pr-1 text-[13px] font-medium text-[#333]"
                            >
                              <span className="whitespace-nowrap">{label}</span>
                              <button
                                type="button"
                                aria-label={`移除待发送操作：${label}`}
                                onClick={() =>
                                  setAgentChanges((prev) =>
                                    prev.filter(
                                      (item) => JSON.stringify(item) !== JSON.stringify(change),
                                    ),
                                  )
                                }
                                className="flex h-5 w-5 items-center justify-center rounded-full bg-[#E5E5E5] text-[#666]"
                              >
                                <X size={10} />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    ) : undefined
                  }
                />
              </div>
              <Separator />
              <TeamField
                value={teams.find((team) => team.id === teamId)?.name ?? '未知团队'}
                loading={repoLoading}
                editable={repoEditable}
                lockReason={repoLockReason}
                onOpen={() => setTeamPickerOpen(true)}
              />
              <Separator />
              {reposLoading ? (
                <div className="px-4 py-3.5">
                  <div className="mb-1 text-[13px] text-muted-foreground">代码库</div>
                  <div className="text-[14px] leading-6 text-muted-foreground">加载中…</div>
                </div>
              ) : !showRepoRow ? (
                <div className="px-4 py-3.5">
                  <div className="mb-1 text-[13px] text-muted-foreground">代码库</div>
                  <div className="text-[14px] leading-6 text-muted-foreground">
                    {noSelectableRepoText}
                  </div>
                </div>
              ) : (
                <RepoField
                  value={repoValue}
                  loading={repoLoading}
                  editable={repoEditable}
                  lockReason={repoLockReason}
                  onOpen={() => setRepoPickerOpen(true)}
                />
              )}
              <Separator />
              {repeatRow}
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
              <div className="px-4 pb-3.5 pt-4">
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  onClick={() => void handleSave()}
                  disabled={submitting || isUploading || repoId === null || reposLoading}
                >
                  {submitting ? '保存中...' : '保存'}
                </Button>
              </div>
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

      <RepoPicker
        visible={repoPickerOpen}
        title="选择代码库"
        repos={teamRepos}
        disabledId={repoId}
        showCurrent
        onSelect={(id) => setRepoId(id)}
        onClose={() => setRepoPickerOpen(false)}
      />

      <TeamPicker
        visible={teamPickerOpen}
        teams={teams}
        selectedId={teamId}
        onSelect={(id) => {
          handleTeamChange(id)
          setTeamPickerOpen(false)
        }}
        onClose={() => setTeamPickerOpen(false)}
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
      <RepeatSheet
        open={repeatOpen}
        state={recurringState}
        onClose={() => setRepeatOpen(false)}
        onConfirm={(next) => setRecurringState(next)}
      />
      <TaskAgentSheet
        open={defaultAgentsOpen}
        task={defaultAgentsSnapshot}
        agents={agents}
        pendingChanges={[]}
        mentionedAgentIds={[defaultAgentsDraft.executor, defaultAgentsDraft.reviewer].filter(
          (id): id is number => id !== null,
        )}
        onClose={() => setSeriesOpen(false)}
        mode="default-agents"
        onConfirm={commitSeries}
        onMention={(agentId) => applySeriesChange({ action: 'assign_agent', agentId })}
        onToggleChange={applySeriesChange}
        onToggleMentionedRole={(agentId, role) =>
          applySeriesChange({ action: 'assign_role', role, toAgentId: agentId })
        }
      />

      <TaskAgentSheet
        open={memberOpen}
        task={task}
        agents={agents}
        currentUserId={currentUserId}
        pendingChanges={agentChanges}
        mentionedAgentIds={mentionedAgentIds}
        onClose={() => setMemberOpen(false)}
        onMention={() => setMemberOpen(false)}
        onToggleChange={(change) =>
          setAgentChanges((prev) =>
            prev.some((item) => JSON.stringify(item) === JSON.stringify(change))
              ? prev.filter((item) => JSON.stringify(item) !== JSON.stringify(change))
              : [...prev, change],
          )
        }
        onToggleMentionedRole={(agentId, role) =>
          setAgentChanges((prev) => [{ action: 'assign_role', role, toAgentId: agentId }, ...prev])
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

function TeamField({
  value,
  loading,
  editable,
  lockReason,
  onOpen,
}: {
  value: string
  loading: boolean
  editable: boolean
  lockReason?: string
  onOpen: () => void
}) {
  if (loading) {
    return (
      <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
        <span className="shrink-0 text-[15px] text-[#344054]">团队</span>
        <span className="ml-auto text-[15px] text-muted-foreground">加载中…</span>
      </div>
    )
  }
  if (editable) {
    return <ActionRow label="团队" value={value} onClick={onOpen} />
  }
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-[15px] text-[#344054]">团队</span>
      <span className="ml-auto flex min-w-0 items-center gap-1">
        <span className="text-scroll text-[15px] text-[#344054]">{value}</span>
        {lockReason && <InfoButton text={lockReason} label="团队不可更换说明" />}
      </span>
    </div>
  )
}

function RepoField({
  value,
  loading,
  editable,
  lockReason,
  onOpen,
}: {
  value: string
  loading: boolean
  editable: boolean
  lockReason?: string
  onOpen: () => void
}) {
  if (loading) {
    return (
      <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
        <span className="shrink-0 text-[15px] text-[#344054]">代码库</span>
        <span className="ml-auto text-[15px] text-muted-foreground">加载中…</span>
      </div>
    )
  }
  if (editable) {
    return <ActionRow label="代码库" value={value} onClick={onOpen} />
  }
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-[15px] text-[#344054]">代码库</span>
      <span className="ml-auto flex min-w-0 items-center gap-1">
        <span className="text-scroll text-[15px] text-[#344054]">{value}</span>
        {lockReason && <InfoButton text={lockReason} label="代码库不可更换说明" />}
      </span>
    </div>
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

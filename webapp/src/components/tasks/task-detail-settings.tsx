/**
 * TaskDetailSettings — 任务详情页主体（/home/tasks/:id/edit）
 *
 * 按任务状态自适应：
 * - 待办（开放且无 Agent）：定义可编辑（标题 / 描述 / 代码库 / 重复任务），卡内「保存」。
 * - 进行中（开放且有 Agent）：标题可在编辑态修改；其余定义只读。
 * - 已关闭：全部只读（重新打开在任务对话输入栏）。
 * 操作区（负责人 / 关注 / 置顶 / 父任务）与危险区在定义卡之外；任务记录在页脚。
 */
import { Check, ChevronRight, Copy, Info, Pencil } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { RepoPicker } from '@/components/repo-picker.js'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import {
  type RecurringFormState,
  RecurringSettings,
  recurringStateFromData,
  validateRecurringState,
} from '@/components/tasks/recurring-settings.js'
import { SetParentPicker } from '@/components/tasks/set-parent-picker.js'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import { selectOwnerCandidates, TaskOwnerSheet } from '@/components/tasks/task-owner-sheet.js'
import { TitleField } from '@/components/tasks/title-field.js'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormCard,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReference } from '@/lib/display-labels'
import { draftToRrule } from '@/lib/rrule-draft'
import { describeRrule } from '@/lib/rrule-utils'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import { isTaskRunning, type TaskActivityCounts } from '@/lib/task-state'
import { cn } from '@/lib/utils'
import type { AgentConfig } from '@/services/agent-store'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import type { TaskDraftAttachment } from '@/services/task-draft-store'
import { useTaskStore } from '@/services/task-store'
import { useUserStore } from '@/services/user-store'
import { formatDateTime } from '@/utils/time-format'

interface TaskDetailSettingsProps {
  task: TaskConfig
  repoName?: string | null
  repos: RepoConfig[]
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
  agents,
  repoEditable,
  repoLoading,
  repoLockReason,
  activity,
}: TaskDetailSettingsProps) {
  const isClosed = task.status === 'closed'
  const isRunning = isTaskRunning(task)
  const isPending = !isClosed && !isRunning

  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description ?? '')
  const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
  const [repoId, setRepoId] = useState<number | null>(task.repoId)
  const [recurringState, setRecurringState] = useState<RecurringFormState>(() =>
    recurringStateFromData(task),
  )
  const [isUploading, setIsUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // 待办下任务凭证的本地草稿；随「保存」一起提交。
  const [credentialDraft, setCredentialDraft] = useState<number[] | null>(null)

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(task.title)
  const [savingTitle, setSavingTitle] = useState(false)

  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false)
  const [parentPickerOpen, setParentPickerOpen] = useState(false)
  const [moveConfirmOpen, setMoveConfirmOpen] = useState(false)

  const [pendingOwner, setPendingOwner] = useState(false)
  const [pendingWatching, setPendingWatching] = useState(false)
  const [pendingPinned, setPendingPinned] = useState(false)
  const [pendingMoving, setPendingMoving] = useState(false)
  const [pendingClose, setPendingClose] = useState(false)

  const users = useUserStore((state) => state.users)
  const getUser = useUserStore((state) => state.getUser)
  const repo = useRepoStore((state) => state.getRepo(task.repoId))
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const { copy, copied } = useClipboard()

  const setOwner = useTaskStore((state) => state.setOwner)
  const setWatching = useTaskStore((state) => state.setWatching)
  const setPinned = useTaskStore((state) => state.setPinned)
  const updateTask = useTaskStore((state) => state.updateTask)
  const closeTask = useTaskStore((state) => state.closeTask)
  const addComment = useTaskStore((state) => state.addComment)
  const fetchSessions = useSessionStore((state) => state.fetchSessions)

  const ownerCandidates = selectOwnerCandidates(users, repo, task.ownerUserId ?? null)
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
  const repoValue = repoName ?? repos.find((item) => item.id === task.repoId)?.name ?? '未知代码库'
  const activityText = activity
    ? `${activity.comments} 条评论 · ${activity.events} 个事件`
    : '— 条评论 · — 个事件'
  const showMoveToPending = isRunning
  const showDanger = !isClosed && (showMoveToPending || task.isRecurring)

  const handleCopy = () => {
    void copy(`[${formatTaskReference(task.id, repoName)}](mention://task/${task.id})`)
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
    try {
      await closeTask(task.id, true)
      toast.success('已永久关闭')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setPendingClose(false)
    }
  }

  const handleSave = async () => {
    if (submitting || isUploading) return
    const recurringError = validateRecurringState(recurringState)
    if (!title.trim() || repoId === null || recurringError) {
      toast.error(recurringError ?? '请填写任务标题并选择代码库')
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
      const repoPatch = repoId !== task.repoId ? { repoId } : {}
      // 换库时服务端会重置为新库自动授权，客户端不覆盖。
      const credentialPatch =
        repoId === task.repoId && credentialDraft ? { credentialIds: credentialDraft } : {}
      const base = { title: title.trim(), description: fullDescription }
      const recurringAgentIds = recurringState.recurringAgentId
        ? [recurringState.recurringAgentId]
        : []
      if (!recurringState.isRecurring) {
        await updateTask(task.id, {
          ...base,
          isRecurring: false,
          ...repoPatch,
          ...credentialPatch,
        })
      } else if (recurringState.triggerMode === 'manual') {
        await updateTask(task.id, {
          ...base,
          isRecurring: true,
          recurrenceRule: null,
          dtstart: null,
          recurringAgentIds,
          ...repoPatch,
          ...credentialPatch,
        })
      } else {
        const { recurrenceRule, dtstart } = draftToRrule(recurringState.draft)
        await updateTask(task.id, {
          ...base,
          isRecurring: true,
          recurrenceRule,
          dtstart,
          recurringAgentIds,
          ...repoPatch,
          ...credentialPatch,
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

  const handleTitleSave = async () => {
    const next = titleDraft.trim()
    if (!next || next === task.title) {
      setEditingTitle(false)
      return
    }
    setSavingTitle(true)
    try {
      await updateTask(task.id, { title: next })
      setEditingTitle(false)
      toast.success('保存成功')
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSavingTitle(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-auto bg-muted/30 pb-6">
        {/* 定义卡 */}
        <FormCard className="mt-4">
          {isPending ? (
            <>
              <TitleField value={title} onChange={setTitle} />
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
                  onUploadingChange={setIsUploading}
                  blockOnFailedUpload
                />
              </div>
              <Separator />
              <RepoField
                value={repoValue}
                loading={repoLoading}
                editable={repoEditable}
                lockReason={repoLockReason}
                onOpen={() => setRepoPickerOpen(true)}
              />
              <Separator />
              <RecurringSettings
                state={recurringState}
                onChange={setRecurringState}
                agents={agents}
                taskMemberAgentIds={[
                  ...task.agentIds,
                  ...task.pausedAgentIds,
                  ...task.recurringAgentIds,
                ]}
                repoId={repoId}
              />
              <TaskCredentialCard
                taskId={task.id}
                repoId={task.repoId}
                credentialIds={task.credentialIds ?? []}
                isRecurring={task.isRecurring === true}
                isPending={isPending}
                canEdit={!isClosed}
                onDraftChange={setCredentialDraft}
              />
              <div className="px-4 pb-3.5">
                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  onClick={() => void handleSave()}
                  disabled={submitting || isUploading}
                >
                  {submitting ? '保存中...' : '保存'}
                </Button>
              </div>
            </>
          ) : (
            <>
              {isClosed ? (
                <LabelValue label="标题" value={task.title} />
              ) : editingTitle ? (
                <div className="px-4 py-3">
                  <div className="mb-1 text-[13px] text-muted-foreground">标题</div>
                  <input
                    type="text"
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    className="w-full border-0 bg-transparent text-[17px] leading-6 text-foreground outline-none"
                  />
                  <div className="mt-2 flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setTitleDraft(task.title)
                        setEditingTitle(false)
                      }}
                      disabled={savingTitle}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={() => void handleTitleSave()}
                      disabled={savingTitle}
                    >
                      {savingTitle ? '保存中...' : '保存'}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="px-4 py-3">
                  <div className="mb-1 text-[13px] text-muted-foreground">标题</div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate text-[16px] text-[#101828]">
                      {task.title}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleDraft(task.title)
                        setEditingTitle(true)
                      }}
                      className="inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-primary active:opacity-70"
                    >
                      <Pencil size={13} />
                      编辑
                    </button>
                  </div>
                </div>
              )}
              <Separator />
              <div className="px-4 py-3.5">
                <div className="mb-1 text-[13px] text-muted-foreground">描述</div>
                <div className="whitespace-pre-wrap text-[15px] leading-relaxed text-[#101828]">
                  {task.description || '—'}
                </div>
              </div>
              <Separator />
              <RepoField
                value={repoValue}
                loading={false}
                editable={false}
                lockReason={repoLockReason}
                onOpen={() => undefined}
              />
              {task.isRecurring && (
                <>
                  <Separator />
                  <RecurringView task={task} agents={agents} />
                </>
              )}
              <TaskCredentialCard
                taskId={task.id}
                repoId={task.repoId}
                credentialIds={task.credentialIds ?? []}
                isRecurring={task.isRecurring === true}
                isPending={isPending}
                canEdit={!isClosed}
                onDraftChange={setCredentialDraft}
              />
            </>
          )}
        </FormCard>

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
          <LabelValue label="评论 / 事件" value={activityText} />
          <Separator />
          <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
            <span className="shrink-0 text-[15px] text-[#344054]">任务引用</span>
            <span className="ml-auto flex min-w-0 items-center gap-2">
              <span className="truncate text-[15px] text-[#344054]">
                {formatTaskReference(task.id, repoName)}
              </span>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-2 py-1 text-[12px] font-semibold text-muted-foreground"
              >
                {copied ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                {copied ? '已复制' : '复制'}
              </button>
            </span>
          </div>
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
                  onClick={() => void handlePermanentClose()}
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

      <SetParentPicker
        open={parentPickerOpen}
        onClose={() => setParentPickerOpen(false)}
        task={task}
      />

      <RepoPicker
        visible={repoPickerOpen}
        title="选择代码库"
        repos={repos}
        disabledId={repoId}
        showCurrent
        onSelect={(id) => setRepoId(id)}
        onClose={() => setRepoPickerOpen(false)}
      />

      <Drawer
        open={moveConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !pendingMoving) setMoveConfirmOpen(false)
        }}
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>移至待办</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              将移除全部智能体，任务回到待办；已产生的会话保留。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter className="pt-4">
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              onClick={() => void handleMoveToPending()}
              disabled={pendingMoving}
            >
              {pendingMoving ? '处理中…' : '确认移至待办'}
            </Button>
            <Button
              variant="ghost"
              size="lg"
              className="w-full"
              disabled={pendingMoving}
              onClick={() => setMoveConfirmOpen(false)}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  )
}

function Separator() {
  return <div className="h-px bg-border mx-4" />
}

function LabelValue({ label, value, warn }: { label: string; value: ReactNode; warn?: boolean }) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-[15px] text-[#344054]">{label}</span>
      <span
        className={cn(
          'ml-auto min-w-0 truncate text-[15px]',
          warn ? 'text-amber-700' : 'text-[#344054]',
        )}
      >
        {value}
      </span>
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
        <span className="truncate text-[15px] text-[#344054]">{value}</span>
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

function RecurringView({ task, agents }: { task: TaskConfig; agents: AgentConfig[] }) {
  const defaultExecutors = task.recurringAgentIds.map(
    (agentId) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
  )
  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">重复任务配置</div>
      <div className="space-y-1.5 text-[14px]">
        <Kv label="触发方式" value={task.recurrenceRule ? '定时触发' : '手动触发'} />
        <Kv label="规则" value={describeRrule(task.recurrenceRule, task.dtstart, 'full')} />
        {task.recurringAgentIds.length > 0 && (
          <Kv label="默认执行" value={defaultExecutors.join(', ')} />
        )}
        <Kv
          label="上次触发"
          value={task.lastTriggeredAt ? formatDateTime(task.lastTriggeredAt) : '-'}
        />
        <Kv label="下次触发" value={task.nextRunAt ? formatDateTime(task.nextRunAt) : '-'} />
      </div>
    </div>
  )
}

function Kv({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right text-[#344054]">{value}</span>
    </div>
  )
}

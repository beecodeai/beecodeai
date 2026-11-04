/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ Workflow 操作
 * Row 2-3: TaskMessageEditor（共享编辑器 + 附件预览 + 操作按钮）
 *
 * 使用 TaskMessageEditor 共享组件复用详情页输入能力。
 */

import {
  ClipboardCheck,
  Hammer,
  Loader2,
  type LucideIcon,
  Pause,
  Play,
  Send,
  UserPlus,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useStore } from 'zustand'
import { useOptionalAppRuntime } from '@/app/app-controller'
import {
  getAttachmentMarkdown,
  getCredentialMarkdown,
} from '@/components/tasks/attachment-utils.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { isTeamVisibleHuman } from '@/components/tasks/task-owner-sheet.js'
import { PASTE_CREDENTIAL_NAME } from '@/components/tasks/temporary-credential-form.js'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'
import { Button } from '@/components/ui'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import {
  agentChangeConflictsWith,
  agentChangesEqual,
  toggleMentionedAgentRole,
} from '@/lib/task-agent-changes.js'
import { isTaskRunning } from '@/lib/task-state.js'
import type { AnyWorkflowStage, WorkflowAction } from '@/lib/task-workflow.js'
import { getAccountScope } from '@/services/account-scope.js'
import { getClient } from '@/services/agent-client.js'
import { type AgentConfig, isEligibleAgent } from '@/services/agent-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useCredentialStore } from '@/services/credential-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import {
  getTaskDraftStore,
  type TaskDraftAttachment,
  type TaskDraftStore,
  useTaskDraftStore,
} from '@/services/task-draft-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useUserStore } from '@/services/user-store.js'
import { bytesToBase64 } from '@/utils/credential-files'
import { isTouchPrimary } from '@/utils/platform'

interface TaskInputBarProps {
  taskId: number
  onSend: (
    content: string,
    workflowAction?: WorkflowAction,
    agentChanges?: TaskAgentChange[],
  ) => Promise<boolean>
  onCloseTask: () => void | Promise<void>
  onReopenTask: () => void
  onTrigger?: () => void
  sending: boolean
  isClosed: boolean
  isRecurring?: boolean
  hasSessions?: boolean
  sessionsLoaded?: boolean
  /** 触发中（API 调用中） */
  triggering?: boolean
  /** 关闭中（API 调用中） */
  closing?: boolean
  /** 重新打开中（API 调用中） */
  reopening?: boolean
  agents?: AgentConfig[]
  currentWorkflowStage?: AnyWorkflowStage
  privilegedMode?: boolean
  /** 任务所属代码库 ID（用于置灰当前代码库） */
  repoId?: number
  task?: TaskConfig
  /** 自动跟进开关（运行中任务在流程 sheet 内展示） */
  autoFollowUpEnabled?: boolean
  autoFollowUpPending?: boolean
  onToggleAutoFollowUp?: (enabled: boolean) => void
  /** 当前用户 id（用户候选排除自己用；测试环境可不传） */
  currentUserId?: number
}

/** 待发送操作 chip 的展示文案与图标 */
function describeAgentChange(
  change: TaskAgentChange,
  getAgentName: (id: number) => string,
): { icon: LucideIcon; label: string } {
  if (change.action === 'assign_role')
    return {
      icon: change.role === 'executor' ? Hammer : ClipboardCheck,
      label: `${getAgentName(change.toAgentId)} 设为${change.role === 'executor' ? '执行者' : '审查者'}`,
    }
  if (change.action === 'pause_agent')
    return { icon: Pause, label: `停用 ${getAgentName(change.agentId)}` }
  if (change.action === 'resume_agent')
    return { icon: Play, label: `恢复 ${getAgentName(change.agentId)}` }
  if (change.action === 'assign_agent')
    return { icon: UserPlus, label: `加入 ${getAgentName(change.agentId)}` }
  return { icon: X, label: `移除 ${getAgentName(change.agentId)}` }
}

function extractMentionedAgentIds(content: string): number[] {
  const ids = new Set<number>()
  for (const match of content.matchAll(/\]\(mention:\/\/agent\/(\d+)\)/g)) ids.add(Number(match[1]))
  return [...ids]
}

export function TaskInputBar({
  taskId,
  onSend,
  onCloseTask,
  onReopenTask,
  onTrigger,
  sending,
  isClosed,
  isRecurring = false,
  hasSessions = false,
  sessionsLoaded = true,
  triggering = false,
  closing = false,
  reopening = false,
  agents = [],
  currentWorkflowStage = 'discussing',
  privilegedMode = false,
  repoId,
  task,
  autoFollowUpEnabled = false,
  autoFollowUpPending = false,
  onToggleAutoFollowUp,
  currentUserId,
}: TaskInputBarProps) {
  const runtime = useOptionalAppRuntime()
  const editorRef = useRef<TaskMessageEditorRef>(null)
  // 面板打开时的输入快照：只有面板里的操作真的往输入框写了内容，关闭后才需要回焦。
  const sheetTextSnapshotRef = useRef<string | null>(null)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [workflowSheetOpen, setWorkflowSheetOpen] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const [isSendingTemporaryCredentials, setIsSendingTemporaryCredentials] = useState(false)
  const isUploadingRef = useRef(false)

  // Sync uploading state to ref for defensive checks (avoids React re-render race)
  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  const [selectedWorkflowAction, setSelectedWorkflowAction] = useState<WorkflowAction | null>(null)

  // 草稿 store：真实 App 按「Server + 账号」建持久化 store；单测/独立预览没有 runtime 时退回内存 store
  const draftScope = runtime?.user ? getAccountScope(runtime.user.id) : null
  const draftStore: TaskDraftStore = useMemo(
    () => (draftScope ? getTaskDraftStore(draftScope) : useTaskDraftStore),
    [draftScope],
  )
  const draftData = useStore(draftStore, (s) => s.drafts[taskId])
  const input = draftData?.text ?? ''
  const attachments = draftData?.attachments ?? []
  const agentChanges = draftData?.agentChanges ?? []
  const setDraft = useStore(draftStore, (s) => s.setDraft)
  const setDraftAgentChanges = useStore(draftStore, (s) => s.setDraftAgentChanges)
  const clearDraft = useStore(draftStore, (s) => s.clearDraft)
  const computers = useComputerStore((s) => s.computers)
  const users = useUserStore((s) => s.users)
  const getUser = useUserStore((s) => s.getUser)

  // 可 @ 智能体 = 本任务已有 ∪ {owner 账号有效且 Computer 未删的：代码库的 ∪ 我自己拥有的}。
  const candidateAgents = useMemo(() => {
    if (!task) return agents
    const memberIds = new Set([...task.agentIds, ...task.pausedAgentIds])
    const teamAgentIds = new Set(task.teamAgentIds ?? [])
    const liveComputerIds = new Set(computers.map((computer) => computer.id))
    const ownedIds = new Set(
      agents
        .filter((agent) =>
          computers.some(
            (computer) =>
              computer.id === agent.computerId && computer.ownerUserId === currentUserId,
          ),
        )
        .map((agent) => agent.id),
    )
    return agents.filter(
      (agent) =>
        memberIds.has(agent.id) ||
        (isEligibleAgent(agent, liveComputerIds) &&
          (teamAgentIds.has(agent.id) || ownedIds.has(agent.id))),
    )
  }, [agents, task, computers, currentUserId])
  const humanCandidates = useMemo(
    () => users.filter((user) => isTeamVisibleHuman(user, task?.teamMemberIds)),
    [users, task?.teamMemberIds],
  )
  const mentionedAgentIds = useMemo(() => extractMentionedAgentIds(input), [input])

  // Refs for latest values (used in callbacks that depend on both text and attachments)
  const textRef = useRef(input)
  const attachmentsRef = useRef(attachments)
  textRef.current = input
  attachmentsRef.current = attachments

  const handleInputChange = useCallback(
    (value: string) => {
      setDraft(taskId, value, attachmentsRef.current)
      if (!task) return
      const mentioned = new Set(extractMentionedAgentIds(value))
      const members = new Set([...task.agentIds, ...task.pausedAgentIds])
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = current.filter(
        (change) =>
          change.action !== 'assign_role' ||
          members.has(change.toAgentId) ||
          mentioned.has(change.toAgentId),
      )
      if (next.length !== current.length) setDraftAgentChanges(taskId, next)
    },
    [taskId, task, draftStore, setDraft, setDraftAgentChanges],
  )

  const handleAttachmentsChange = useCallback(
    (newAttachments: TaskDraftAttachment[]) => {
      setDraft(taskId, textRef.current, newAttachments)
    },
    [taskId, setDraft],
  )

  /**
   * 暂存/取消一条成员/职责操作（同一角色或同一成员动作只保留最新一条）。
   * 操作不直接生效，随下一次评论原子发送。
   */
  const handleToggleAgentChange = useCallback(
    (change: TaskAgentChange) => {
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = current.some((item) => agentChangesEqual(item, change))
        ? current.filter((item) => !agentChangesEqual(item, change))
        : [...current.filter((item) => !agentChangeConflictsWith(item, change)), change]
      setDraftAgentChanges(taskId, next)
    },
    [taskId, draftStore, setDraftAgentChanges],
  )

  const handleToggleMentionedRole = useCallback(
    (agentId: number, role: 'executor' | 'reviewer') => {
      const current = draftStore.getState().drafts[taskId]?.agentChanges ?? []
      setDraftAgentChanges(taskId, toggleMentionedAgentRole(current, agentId, role))
    },
    [taskId, draftStore, setDraftAgentChanges],
  )

  // 单一「能否发送」判定：发送按钮、发送动作与 Ctrl/⌘+Enter 共用同一份内容判断。
  // 流程动作的正文对负责人可选，选中动作本身就可以发送（附件等要求由 server 校验）。
  const canSend = Boolean(
    input.trim() ||
      attachments.length > 0 ||
      agentChanges.length > 0 ||
      selectedWorkflowAction !== null,
  )

  const handleSend = useCallback(async () => {
    const text = input.trim()
    if (!canSend) return
    if (sending || isUploadingRef.current || isSendingTemporaryCredentials) return

    const originalAttachments = attachments
    const staged = attachments.filter(
      (attachment) => attachment.status === 'staged-temporary-credential',
    )
    const createdCredentials: Array<{ credentialId: number; name: string }> = []
    if (staged.length > 0) {
      if (!getClient()) {
        toast.error('服务未就绪，请稍后重试')
        return
      }
      setIsSendingTemporaryCredentials(true)
      try {
        for (const attachment of staged) {
          const result =
            'text' in attachment
              ? await useCredentialStore.getState().createTemporaryCredential({
                  taskId,
                  name: PASTE_CREDENTIAL_NAME,
                  content: attachment.text,
                  contentEncoding: 'utf8',
                })
              : await (async () => {
                  const bytes = new Uint8Array(await attachment.file.arrayBuffer())
                  return useCredentialStore.getState().createTemporaryCredential({
                    taskId,
                    name: attachment.name,
                    content: bytesToBase64(bytes),
                    contentEncoding: 'base64',
                  })
                })()
          createdCredentials.push({ credentialId: result.credentialId, name: result.name })
        }
      } catch (error) {
        await Promise.allSettled(
          createdCredentials.map((item) =>
            useCredentialStore.getState().deleteCredential(item.credentialId),
          ),
        )
        if (createdCredentials.length > 0) void useTaskStore.getState().loadTask(taskId)
        setIsSendingTemporaryCredentials(false)
        const code = (error as { code?: string }).code
        toast.error(
          code === 'ObjectInUse' ? '任务已关闭，无法上传临时凭证' : '临时凭证创建失败，请重试',
        )
        return
      }
    }

    // 普通附件走附件 markdown；临时凭证走 credential mention（两者互不混入）。
    const readyAttachments = attachments.filter((attachment) => attachment.status === 'ready')
    const attachmentMd = getAttachmentMarkdown(
      readyAttachments.map((att) => ({
        contentRef: att.contentRef,
        name: att.name,
        previewUrl: att.previewData,
        type: att.type,
      })),
    )
    const credentialMd = getCredentialMarkdown(createdCredentials)
    const content = [text, attachmentMd, credentialMd].filter(Boolean).join('\n\n')

    const sent =
      agentChanges.length > 0
        ? await onSend(content, selectedWorkflowAction ?? undefined, agentChanges)
        : selectedWorkflowAction
          ? await onSend(content, selectedWorkflowAction)
          : await onSend(content)
    if (sent) {
      clearDraft(taskId)
      setSelectedWorkflowAction(null)
    } else if (createdCredentials.length > 0) {
      await Promise.allSettled(
        createdCredentials.map((item) =>
          useCredentialStore.getState().deleteCredential(item.credentialId),
        ),
      )
      setDraft(taskId, input, originalAttachments)
    }
    // 临时凭证会改任务的 credentialIds；刷新任务行让「任务凭证」卡反映最新集合，
    // 同时刷新凭证列表（taskCount / 可见性变化）。
    if (createdCredentials.length > 0) {
      void useTaskStore.getState().loadTask(taskId)
      void useCredentialStore.getState().refreshCredentials()
    }
    setIsSendingTemporaryCredentials(false)
  }, [
    taskId,
    input,
    attachments,
    agentChanges,
    sending,
    canSend,
    selectedWorkflowAction,
    onSend,
    clearDraft,
    isSendingTemporaryCredentials,
    setDraft,
  ])

  const restoreEditorFocus = useCallback(() => editorRef.current?.focus(), [])
  const rememberSheetText = useCallback(() => {
    sheetTextSnapshotRef.current = textRef.current
  }, [])
  // 桌面端面板关闭后始终回焦（Ctrl/⌘+Enter 可直接发送）；
  // 触摸设备只有操作往输入框写入了内容才回焦：切角色、选流程动作只会多弹一次软键盘。
  const restoreEditorFocusAfterSheet = useCallback(() => {
    const textAtOpen = sheetTextSnapshotRef.current
    sheetTextSnapshotRef.current = null
    if (isTouchPrimary() && (textAtOpen === null || textAtOpen === textRef.current)) return
    restoreEditorFocus()
  }, [restoreEditorFocus])
  const closeAgentSheet = useCallback(() => setMentionPickerOpen(false), [])
  const handleMentionPick = useCallback(
    (agentId: number) => {
      editorRef.current?.insertMention(
        agentId,
        agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
      )
      requestAnimationFrame(restoreEditorFocus)
    },
    [agents, restoreEditorFocus],
  )
  const handleMentionUserPick = useCallback(
    (userId: number) => {
      editorRef.current?.insertUserMention(userId, getUser(userId)?.displayName ?? '用户')
      requestAnimationFrame(restoreEditorFocus)
    },
    [getUser, restoreEditorFocus],
  )
  const openMentionPicker = useCallback(() => {
    rememberSheetText()
    setMentionPickerOpen(true)
    // 代码库的智能体只在 repo/get 详情里；打开选择器时按需拉取。
    if (task && task.repoId !== null)
      void useRepoStore
        .getState()
        .fetchRepo(task.repoId)
        .catch(() => undefined)
  }, [rememberSheetText, task])
  const handleTriggeredMention = useCallback(() => {
    if (isClosed) return
    openMentionPicker()
    // 先记录快照（此时 @ 还在），再删掉触发用的 @：取消选择后仍然回到输入状态。
    editorRef.current?.consumeMentionTrigger()
  }, [isClosed, openMentionPicker])

  const handleSubmitShortcut = useCallback(() => {
    void handleSend()
  }, [handleSend])

  const getAgentName = useCallback(
    (agentId: number) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除智能体',
    [agents],
  )
  // 占位文案保持简单直接，不随流程动作变化。
  const placeholder = '输入评论...'
  // 负责人动作（批准 / 验收 / 退回 / 结束 / 特权）：本人是负责人；任务没有负责人时，创建人操作
  // 会在服务端先成为负责人，所以也算可用。其余成员只能看、不能点。
  const canUseOwnerActions =
    task !== undefined &&
    (task.ownerUserId != null
      ? task.ownerUserId === currentUserId
      : task.createdByUserId != null && task.createdByUserId === currentUserId)
  // 自动跟进只在运行中、未关闭、未完成时展示；没有负责人权限的成员只能关、不能开。
  const autoFollowUp =
    task !== undefined && !isClosed && task.workflowStage !== 'done' && isTaskRunning(task)
      ? {
          enabled: autoFollowUpEnabled,
          pending: autoFollowUpPending,
          canEnable: canUseOwnerActions,
        }
      : undefined

  // 失去负责人动作权限（负责人转交、任务被他人接管）时清掉已选动作，避免挂着发不出去的指令。
  useEffect(() => {
    if (!canUseOwnerActions) setSelectedWorkflowAction(null)
  }, [canUseOwnerActions])

  return (
    <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}>
      {/* Floating card */}
      <div
        className="relative mx-0 mb-0 bg-white rounded-t-2xl"
        style={{
          boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
        }}
      >
        <TaskInputQuickActions
          isRecurring={isRecurring}
          sessionsLoaded={sessionsLoaded}
          hasSessions={hasSessions}
          isClosed={isClosed}
          triggering={triggering}
          sending={sending}
          closing={closing}
          reopening={reopening}
          selectedWorkflowAction={selectedWorkflowAction}
          currentStage={currentWorkflowStage}
          onTrigger={onTrigger}
          onOpenAgents={openMentionPicker}
          onOpenWorkflow={() => {
            rememberSheetText()
            setWorkflowSheetOpen(true)
          }}
          onCloseTask={onCloseTask}
          onReopenTask={onReopenTask}
        />

        {/* Separator */}
        <div className="mx-4 h-px bg-[#F0F0F0]" />

        {/* Row 2-3: Shared TaskMessageEditor + Send button via children */}
        <div className="px-4 pt-2">
          <TaskMessageEditor
            ref={editorRef}
            taskId={taskId}
            allowTemporaryCredentials={!isClosed}
            text={input}
            onTextChange={handleInputChange}
            placeholder={placeholder}
            attachments={attachments}
            onAttachmentsChange={handleAttachmentsChange}
            disabled={sending || isSendingTemporaryCredentials}
            allowedCategories={['agent', 'credential', 'repo', 'user']}
            repoId={repoId}
            teamId={task?.teamId}
            onTriggerMention={handleTriggeredMention}
            onUploadingChange={handleUploadingChange}
            onSubmitShortcut={handleSubmitShortcut}
            belowAttachments={
              agentChanges.length > 0 ? (
                <div className="flex items-center gap-2 pt-2 overflow-x-auto">
                  {agentChanges.map((change) => {
                    const { icon: Icon, label } = describeAgentChange(change, getAgentName)
                    return (
                      <div
                        key={`${change.action}-${'role' in change ? change.role : change.agentId}-${'toAgentId' in change ? change.toAgentId : change.agentId}`}
                        className="flex shrink-0 items-center gap-1.5 rounded-full bg-[#F5F5F5] pl-2.5 pr-1 py-1 text-[13px] font-medium text-[#333]"
                      >
                        <Icon size={13} className="text-[#666]" />
                        <span className="whitespace-nowrap">{label}</span>
                        <button
                          type="button"
                          aria-label={`移除待发送操作：${label}`}
                          disabled={sending}
                          onClick={() => handleToggleAgentChange(change)}
                          className="w-5 h-5 rounded-full bg-[#E5E5E5] text-[#666] flex items-center justify-center disabled:opacity-50"
                        >
                          <X size={10} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              ) : undefined
            }
          >
            <Button
              variant={canSend ? 'primary' : 'secondary'}
              size="icon"
              className="shrink-0 rounded-full h-10 w-10"
              onClick={handleSend}
              disabled={!canSend || sending || isUploading || isSendingTemporaryCredentials}
              title="发送（Ctrl/⌘Enter）"
              aria-label="发送（Ctrl/⌘Enter）"
            >
              {sending || isSendingTemporaryCredentials ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Send size={16} />
              )}
            </Button>
          </TaskMessageEditor>
        </div>
      </div>

      {task && (
        <TaskAgentSheet
          open={mentionPickerOpen}
          task={task}
          agents={candidateAgents}
          humans={humanCandidates}
          currentUserId={currentUserId}
          ownerUserId={task.ownerUserId ?? null}
          createdByUserId={task.createdByUserId ?? null}
          onMentionUser={handleMentionUserPick}
          pendingChanges={agentChanges}
          mentionedAgentIds={mentionedAgentIds}
          onClose={closeAgentSheet}
          onAfterClose={restoreEditorFocusAfterSheet}
          onMention={handleMentionPick}
          onToggleChange={handleToggleAgentChange}
          onToggleMentionedRole={handleToggleMentionedRole}
        />
      )}

      <WorkflowSheet
        open={workflowSheetOpen}
        currentStage={currentWorkflowStage}
        privilegedMode={privilegedMode}
        canUseOwnerActions={canUseOwnerActions}
        selectedAction={selectedWorkflowAction}
        onClose={() => setWorkflowSheetOpen(false)}
        onSelect={(action) => {
          setSelectedWorkflowAction(action)
        }}
        onAfterClose={restoreEditorFocusAfterSheet}
        autoFollowUp={autoFollowUp}
        onToggleAutoFollowUp={onToggleAutoFollowUp}
      />
    </div>
  )
}

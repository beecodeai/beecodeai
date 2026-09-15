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
import { useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import type { CloseHoldState } from '@/components/tasks/task-input-quick-actions.js'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'
import { Button } from '@/components/ui'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import {
  agentChangeConflictsWith,
  agentChangesEqual,
  toggleMentionedAgentRole,
} from '@/lib/task-agent-changes.js'
import {
  isHumanWorkflowContentOptional,
  WORKFLOW_ACTION_LABELS,
  type WorkflowAction,
  type WorkflowStage,
} from '@/lib/task-workflow.js'
import { getClient } from '@/services/agent-client.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { type TaskDraftAttachment, useTaskDraftStore } from '@/services/task-draft-store.js'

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
  currentWorkflowStage?: WorkflowStage
  privilegedMode?: boolean
  /** 任务所属代码库 ID（用于置灰当前代码库） */
  repoId?: number
  task?: TaskConfig
  onCloseHoldStateChange?: (state: CloseHoldState) => void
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
  onCloseHoldStateChange,
}: TaskInputBarProps) {
  const editorRef = useRef<TaskMessageEditorRef>(null)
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

  // 草稿 store
  const draftData = useTaskDraftStore((s) => s.drafts[taskId])
  const input = draftData?.text ?? ''
  const attachments = draftData?.attachments ?? []
  const agentChanges = draftData?.agentChanges ?? []
  const setDraft = useTaskDraftStore((s) => s.setDraft)
  const setDraftAgentChanges = useTaskDraftStore((s) => s.setDraftAgentChanges)
  const clearDraft = useTaskDraftStore((s) => s.clearDraft)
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
      const current = useTaskDraftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = current.filter(
        (change) =>
          change.action !== 'assign_role' ||
          members.has(change.toAgentId) ||
          mentioned.has(change.toAgentId),
      )
      if (next.length !== current.length) setDraftAgentChanges(taskId, next)
    },
    [taskId, task, setDraft, setDraftAgentChanges],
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
      const current = useTaskDraftStore.getState().drafts[taskId]?.agentChanges ?? []
      const next = current.some((item) => agentChangesEqual(item, change))
        ? current.filter((item) => !agentChangesEqual(item, change))
        : [...current.filter((item) => !agentChangeConflictsWith(item, change)), change]
      setDraftAgentChanges(taskId, next)
    },
    [taskId, setDraftAgentChanges],
  )

  const handleToggleMentionedRole = useCallback(
    (agentId: number, role: 'executor' | 'reviewer') => {
      const current = useTaskDraftStore.getState().drafts[taskId]?.agentChanges ?? []
      setDraftAgentChanges(taskId, toggleMentionedAgentRole(current, agentId, role))
    },
    [taskId, setDraftAgentChanges],
  )

  const handleSend = useCallback(async () => {
    const text = input.trim()
    const mayOmitContent =
      selectedWorkflowAction !== null && isHumanWorkflowContentOptional(selectedWorkflowAction)
    if (!text && attachments.length === 0 && agentChanges.length === 0 && !mayOmitContent) return
    if (sending || isUploadingRef.current || isSendingTemporaryCredentials) return

    const originalAttachments = attachments
    let resolvedAttachments = attachments
    const uploadedTemporaryIds: string[] = []
    const staged = attachments.filter(
      (attachment) => attachment.status === 'staged-temporary-credential',
    )
    if (staged.length > 0) {
      const client = getClient()
      if (!client) {
        toast.error('上传服务未就绪，请稍后重试')
        return
      }
      setIsSendingTemporaryCredentials(true)
      try {
        for (const attachment of staged) {
          const result = await client.attachment.upload({
            taskId,
            file: attachment.file,
            isTemporaryCredential: true,
            onProgress: (loaded) => {
              resolvedAttachments = resolvedAttachments.map((item) =>
                item.id === attachment.id && item.status === 'staged-temporary-credential'
                  ? { ...item, loaded }
                  : item,
              )
              setDraft(taskId, input, resolvedAttachments)
            },
          })
          uploadedTemporaryIds.push(result.id)
          resolvedAttachments = resolvedAttachments.map((item) =>
            item.id === attachment.id
              ? {
                  id: result.id,
                  contentRef: result.attachmentRef,
                  name: result.filename,
                  previewData: attachment.previewData,
                  type: attachment.type,
                  size: result.sizeBytes,
                  status: 'ready' as const,
                  isTemporaryCredential: true,
                }
              : item,
          )
          setDraft(taskId, input, resolvedAttachments)
        }
      } catch {
        await Promise.allSettled(uploadedTemporaryIds.map((id) => client.attachment.delete(id)))
        setDraft(taskId, input, originalAttachments)
        setIsSendingTemporaryCredentials(false)
        toast.error('临时凭证上传失败，请重试')
        return
      }
    }

    const attachmentMd = getAttachmentMarkdown(
      resolvedAttachments.map((att) => ({
        ...('contentRef' in att ? { contentRef: att.contentRef } : { contentRef: '' }),
        name: att.name,
        previewUrl: att.previewData,
        type: att.type,
        isTemporaryCredential: att.status === 'ready' ? att.isTemporaryCredential : true,
      })),
    )
    const content = [text, attachmentMd].filter(Boolean).join('\n\n')

    const sent =
      agentChanges.length > 0
        ? await onSend(content, selectedWorkflowAction ?? undefined, agentChanges)
        : selectedWorkflowAction
          ? await onSend(content, selectedWorkflowAction)
          : await onSend(content)
    if (sent) {
      clearDraft(taskId)
      setSelectedWorkflowAction(null)
    } else if (uploadedTemporaryIds.length > 0) {
      const client = getClient()
      if (client)
        await Promise.allSettled(uploadedTemporaryIds.map((id) => client.attachment.delete(id)))
      setDraft(taskId, input, originalAttachments)
    }
    setIsSendingTemporaryCredentials(false)
  }, [
    taskId,
    input,
    attachments,
    agentChanges,
    sending,
    selectedWorkflowAction,
    onSend,
    clearDraft,
    isSendingTemporaryCredentials,
    setDraft,
  ])

  const restoreEditorFocus = useCallback(() => editorRef.current?.focus(), [])
  const closeAgentSheet = useCallback(() => setMentionPickerOpen(false), [])
  const handleMentionPick = useCallback(
    (agentId: number) => {
      editorRef.current?.insertMention(
        agentId,
        agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
      )
      requestAnimationFrame(restoreEditorFocus)
    },
    [agents, restoreEditorFocus],
  )
  const handleTriggeredMention = useCallback(() => {
    if (isClosed) return
    editorRef.current?.consumeMentionTrigger()
    setMentionPickerOpen(true)
  }, [isClosed])

  const handleSubmitShortcut = useCallback(() => {
    void handleSend()
  }, [handleSend])

  const getAgentName = useCallback(
    (agentId: number) => agents.find((agent) => agent.id === agentId)?.name ?? '已删除 Agent',
    [agents],
  )
  const workflowContentOptional =
    selectedWorkflowAction !== null && isHumanWorkflowContentOptional(selectedWorkflowAction)
  const placeholder = selectedWorkflowAction
    ? workflowContentOptional
      ? `可选：补充「${WORKFLOW_ACTION_LABELS[selectedWorkflowAction]}」的说明...`
      : `请填写「${WORKFLOW_ACTION_LABELS[selectedWorkflowAction]}」的评论...`
    : '输入指令...'

  const hasAttachments = attachments.length > 0
  const canSend = Boolean(
    input.trim() || hasAttachments || agentChanges.length > 0 || workflowContentOptional,
  )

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
          onTrigger={onTrigger}
          onOpenAgents={() => setMentionPickerOpen(true)}
          onOpenWorkflow={() => setWorkflowSheetOpen(true)}
          onCloseTask={onCloseTask}
          onCloseHoldStateChange={onCloseHoldStateChange}
          onReopenTask={onReopenTask}
        />

        {/* Separator */}
        <div className="mx-4 h-px bg-[#F0F0F0]" />

        {/* Row 2-3: Shared TaskMessageEditor + Send button via children */}
        <div className="px-4 pt-2">
          <TaskMessageEditor
            ref={editorRef}
            taskId={taskId}
            allowTemporaryCredentials
            text={input}
            onTextChange={handleInputChange}
            placeholder={placeholder}
            attachments={attachments}
            onAttachmentsChange={handleAttachmentsChange}
            disabled={sending || isSendingTemporaryCredentials}
            allowedCategories={['agent', 'credential', 'repo']}
            repoId={repoId}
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
          agents={agents}
          pendingChanges={agentChanges}
          mentionedAgentIds={mentionedAgentIds}
          onClose={closeAgentSheet}
          onAfterClose={restoreEditorFocus}
          onMention={handleMentionPick}
          onToggleChange={handleToggleAgentChange}
          onToggleMentionedRole={handleToggleMentionedRole}
        />
      )}

      <WorkflowSheet
        open={workflowSheetOpen}
        currentStage={currentWorkflowStage}
        privilegedMode={privilegedMode}
        selectedAction={selectedWorkflowAction}
        onClose={() => setWorkflowSheetOpen(false)}
        onSelect={(action) => {
          setSelectedWorkflowAction(action)
        }}
      />
    </div>
  )
}

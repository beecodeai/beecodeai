/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ Workflow 操作
 * Row 2-3: TaskMessageEditor（共享编辑器 + 附件预览 + 操作按钮）
 *
 * 使用 TaskMessageEditor 共享组件复用详情页输入能力。
 */

import { Loader2, Send } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'
import { Button } from '@/components/ui'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import {
  isHumanWorkflowContentOptional,
  WORKFLOW_ACTION_LABELS,
  type WorkflowAction,
  type WorkflowStage,
} from '@/lib/task-workflow.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { type TaskDraftAttachment, useTaskDraftStore } from '@/services/task-draft-store.js'

interface TaskInputBarProps {
  taskId: number
  onSend: (content: string, workflowAction?: WorkflowAction) => Promise<boolean>
  onCloseTask: () => void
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
  onAssignTaskRole?: (agentId: number, role: TaskRole) => Promise<void>
  onPauseTaskAgent?: (agentId: number) => Promise<void>
  onResumeTaskAgent?: (agentId: number) => Promise<void>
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
  onAssignTaskRole,
  onPauseTaskAgent,
  onResumeTaskAgent,
}: TaskInputBarProps) {
  const editorRef = useRef<TaskMessageEditorRef>(null)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [workflowSheetOpen, setWorkflowSheetOpen] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const isUploadingRef = useRef(false)

  // Sync uploading state to ref for defensive checks (avoids React re-render race)
  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  const [selectedWorkflowAction, setSelectedWorkflowAction] = useState<WorkflowAction | null>(null)

  // 草稿 store
  const draftSelector = useCallback(
    (s: { drafts: Record<string, { text: string; attachments: TaskDraftAttachment[] }> }) =>
      s.drafts[taskId],
    [taskId],
  )
  const draftData = useTaskDraftStore(draftSelector)
  const input = draftData?.text ?? ''
  const attachments = draftData?.attachments ?? []
  const setDraft = useTaskDraftStore((s) => s.setDraft)
  const clearDraft = useTaskDraftStore((s) => s.clearDraft)

  // Refs for latest values (used in callbacks that depend on both text and attachments)
  const textRef = useRef(input)
  const attachmentsRef = useRef(attachments)
  textRef.current = input
  attachmentsRef.current = attachments

  const handleInputChange = useCallback(
    (value: string) => {
      setDraft(taskId, value, attachmentsRef.current)
    },
    [taskId, setDraft],
  )

  const handleAttachmentsChange = useCallback(
    (newAttachments: TaskDraftAttachment[]) => {
      setDraft(taskId, textRef.current, newAttachments)
    },
    [taskId, setDraft],
  )

  const handleSend = useCallback(async () => {
    const text = input.trim()
    const mayOmitContent =
      selectedWorkflowAction !== null && isHumanWorkflowContentOptional(selectedWorkflowAction)
    if (!text && attachments.length === 0 && !mayOmitContent) return
    if (sending || isUploadingRef.current) return

    const attachmentMd = getAttachmentMarkdown(
      attachments.map((att) => ({
        contentRef: att.contentRef,
        name: att.name,
        previewUrl: att.previewData,
        type: att.type,
      })),
    )
    const content = [text, attachmentMd].filter(Boolean).join('\n\n')

    const sent = selectedWorkflowAction
      ? await onSend(content, selectedWorkflowAction)
      : await onSend(content)
    if (sent) {
      clearDraft(taskId)
      setSelectedWorkflowAction(null)
    }
  }, [taskId, input, attachments, sending, selectedWorkflowAction, onSend, clearDraft])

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

  const workflowContentOptional =
    selectedWorkflowAction !== null && isHumanWorkflowContentOptional(selectedWorkflowAction)
  const placeholder = selectedWorkflowAction
    ? workflowContentOptional
      ? `可选：补充「${WORKFLOW_ACTION_LABELS[selectedWorkflowAction]}」的说明...`
      : `请填写「${WORKFLOW_ACTION_LABELS[selectedWorkflowAction]}」的评论...`
    : '输入指令...'

  const hasAttachments = attachments.length > 0
  const canSend = Boolean(input.trim() || hasAttachments || workflowContentOptional)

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
          onReopenTask={onReopenTask}
        />

        {/* Separator */}
        <div className="mx-4 h-px bg-[#F0F0F0]" />

        {/* Row 2-3: Shared TaskMessageEditor + Send button via children */}
        <div className="px-4 pt-2">
          <TaskMessageEditor
            ref={editorRef}
            taskId={taskId}
            text={input}
            onTextChange={handleInputChange}
            placeholder={placeholder}
            attachments={attachments}
            onAttachmentsChange={handleAttachmentsChange}
            disabled={sending}
            allowedCategories={['agent', 'credential', 'repo']}
            repoId={repoId}
            onTriggerMention={handleTriggeredMention}
            onUploadingChange={handleUploadingChange}
            onSubmitShortcut={handleSubmitShortcut}
          >
            <Button
              variant={canSend ? 'primary' : 'secondary'}
              size="icon"
              className="shrink-0 rounded-full h-10 w-10"
              onClick={handleSend}
              disabled={!canSend || sending || isUploading}
              title="发送（Ctrl/⌘Enter）"
              aria-label="发送（Ctrl/⌘Enter）"
            >
              {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            </Button>
          </TaskMessageEditor>
        </div>
      </div>

      {task && onAssignTaskRole && onPauseTaskAgent && onResumeTaskAgent && (
        <TaskAgentSheet
          open={mentionPickerOpen}
          task={task}
          agents={agents}
          onClose={closeAgentSheet}
          onAfterClose={restoreEditorFocus}
          onMention={handleMentionPick}
          onAssignRole={onAssignTaskRole}
          onPause={onPauseTaskAgent}
          onResume={onResumeTaskAgent}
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

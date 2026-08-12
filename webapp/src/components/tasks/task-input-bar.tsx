/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ Workflow 操作
 * Row 2-3: TaskMessageEditor（共享编辑器 + 附件预览 + 操作按钮）
 *
 * 使用 TaskMessageEditor 共享组件复用详情页输入能力。
 */

import { AtSign, GitBranch, Loader2, Play, Send, XCircle } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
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
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { type TaskDraftAttachment, useTaskDraftStore } from '@/services/task-draft-store.js'

interface TaskInputBarProps {
  taskId: string
  onSend: (content: string, workflowAction?: WorkflowAction) => Promise<boolean>
  onCloseTask: () => void
  onReopenTask: () => void
  onTrigger?: () => void
  sending: boolean
  isClosed: boolean
  isRecurring?: boolean
  hasSessions?: boolean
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
  repoId?: string
  task?: TaskConfig
  onAddTaskAgent?: (agentId: string) => Promise<void>
  onAssignTaskRole?: (agentId: string, role: TaskRole) => Promise<void>
  onPauseTaskAgent?: (agentId: string) => Promise<void>
  onResumeTaskAgent?: (agentId: string) => Promise<void>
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
  triggering = false,
  closing = false,
  reopening = false,
  agents = [],
  currentWorkflowStage = 'discussing',
  privilegedMode = false,
  repoId,
  task,
  onAddTaskAgent,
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
    (agentId: string) => {
      editorRef.current?.insertMention(agentId)
      requestAnimationFrame(restoreEditorFocus)
    },
    [restoreEditorFocus],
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
        {/* Row 1: Quick action pills + Workflow 操作 */}
        <div className="flex items-center gap-2 px-4 pt-3 pb-2 overflow-x-auto">
          {/* 重复任务空闲：执行按钮 */}
          {isRecurring && !hasSessions && !isClosed && (
            <button
              type="button"
              onClick={onTrigger}
              disabled={triggering}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
            >
              {triggering ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
              {triggering ? '触发中…' : '执行'}
            </button>
          )}

          {/* 分配 Agent（@ 图标，触发 mention picker） */}
          <button
            type="button"
            onClick={() => setMentionPickerOpen(true)}
            disabled={sending || isClosed}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
          >
            <AtSign size={13} />
            智能体
          </button>

          <button
            type="button"
            onClick={() => setWorkflowSheetOpen(true)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-[14px] font-medium transition-all active:scale-95',
              selectedWorkflowAction
                ? 'bg-primary text-primary-foreground'
                : 'bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED]',
            )}
          >
            <GitBranch size={13} />
            {selectedWorkflowAction ? WORKFLOW_ACTION_LABELS[selectedWorkflowAction] : '流程'}
          </button>

          {/* 关闭/重新打开按钮 */}
          {isClosed ? (
            <button
              type="button"
              onClick={onReopenTask}
              disabled={reopening}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
            >
              重新打开
            </button>
          ) : (
            <>
              {/* 普通任务 或 重复任务执行中：显示关闭按钮 */}
              {(!isRecurring || hasSessions) && (
                <button
                  type="button"
                  onClick={onCloseTask}
                  disabled={closing}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#DC3545] hover:bg-[#FDE8E8] active:scale-95 transition-all disabled:opacity-50"
                >
                  {closing ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
                  关闭任务
                </button>
              )}
            </>
          )}
        </div>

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
          onAdd={onAddTaskAgent}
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

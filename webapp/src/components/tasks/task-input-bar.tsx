/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ 内联 Stage 选择器
 * Row 2-3: TaskMessageEditor（共享编辑器 + 附件预览 + 操作按钮）
 *
 * 使用 TaskMessageEditor 共享组件复用详情页输入能力。
 */

import { AtSign, Flag, GitBranch, Loader2, Play, Send, XCircle } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { getAttachmentMarkdown } from '@/components/tasks/attachment-utils.js'
import { StageSelectorSheet } from '@/components/tasks/stage-selector-sheet.js'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'
import { Button } from '@/components/ui'
import type { TaskConfig, TaskRole } from '@/lib/schemas/task-events.js'
import {
  WORKFLOW_ACTION_LABELS,
  type WorkflowAction,
  type WorkflowStage,
} from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils.js'
import type { AgentConfig } from '@/services/agent-store.js'
import type { StageConfig } from '@/services/stage-store.js'
import { type TaskDraftAttachment, useTaskDraftStore } from '@/services/task-draft-store.js'

interface TaskInputBarProps {
  taskId: string
  onSend: (content: string, stage?: string, workflowAction?: WorkflowAction) => Promise<boolean>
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
  /** 可选阶段列表（来自 useStageStore） */
  stages?: StageConfig[]
  /** 任务当前阶段 */
  currentStage?: string | null
  currentWorkflowStage?: WorkflowStage
  /** 任务所属代码库 ID（用于置灰当前代码库） */
  repoId?: string
  task?: TaskConfig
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
  stages = [],
  currentStage = null,
  currentWorkflowStage = 'discussing',
  repoId,
  task,
  onAssignTaskRole,
  onPauseTaskAgent,
  onResumeTaskAgent,
}: TaskInputBarProps) {
  const editorRef = useRef<TaskMessageEditorRef>(null)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [stageSelectorOpen, setStageSelectorOpen] = useState(false)
  const [workflowSheetOpen, setWorkflowSheetOpen] = useState(false)
  const [isUploading, setIsUploading] = useState(false)
  const isUploadingRef = useRef(false)

  // Sync uploading state to ref for defensive checks (avoids React re-render race)
  const handleUploadingChange = useCallback((v: boolean) => {
    isUploadingRef.current = v
    setIsUploading(v)
  }, [])

  // 选中的 Stage（用于本次评论，不立即生效）
  const [selectedStage, setSelectedStage] = useState<string | null>(null)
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
    if (!text && attachments.length === 0) return
    if (sending || isUploadingRef.current) return

    const attachmentMd = getAttachmentMarkdown(
      attachments.map((att) => ({
        path: att.path,
        name: att.name,
        previewUrl: att.previewData,
        type: att.type,
      })),
    )
    const content = [text, attachmentMd].filter(Boolean).join('\n\n')

    const sent = selectedWorkflowAction
      ? await onSend(content, undefined, selectedWorkflowAction)
      : await onSend(content, selectedStage ?? undefined)
    if (sent) {
      clearDraft(taskId)
      setSelectedStage(null)
      setSelectedWorkflowAction(null)
    }
  }, [
    taskId,
    input,
    attachments,
    sending,
    selectedStage,
    selectedWorkflowAction,
    onSend,
    clearDraft,
  ])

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

  const handleStageConfirm = useCallback(
    async (stageId: string | null) => {
      setSelectedStage(stageId)
      if (stageId) setSelectedWorkflowAction(null)
      if (stageId && stageId !== selectedStage) {
        // 选择新 stage：填充 autoComment
        const stage = stages.find((s) => s.id === stageId)
        if (stage?.autoComment) {
          setDraft(taskId, stage.autoComment, attachmentsRef.current)
        }
      } else if (stageId === null) {
        // 清除 stage：同时清空编辑器中的 autoComment
        const prevStage = stages.find((s) => s.id === selectedStage)
        if (prevStage?.autoComment && input === prevStage.autoComment) {
          clearDraft(taskId)
        }
      }
    },
    [stages, taskId, setDraft, clearDraft, selectedStage, input],
  )

  // 当前选中的 Stage 配置
  const selectedStageConfig = useMemo(
    () => (selectedStage ? stages.find((s) => s.id === selectedStage) : null),
    [selectedStage, stages],
  )

  // Placeholder: 优先用选中 stage 的 autoComment，否则用默认文本
  const placeholder = selectedWorkflowAction
    ? `请填写「${WORKFLOW_ACTION_LABELS[selectedWorkflowAction]}」的评论...`
    : (selectedStageConfig?.autoComment ?? '输入指令...')

  const hasAttachments = attachments.length > 0

  return (
    <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}>
      {/* Floating card */}
      <div
        className="relative mx-0 mb-0 bg-white rounded-t-2xl"
        style={{
          boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
        }}
      >
        {/* Row 1: Quick action pills + 内联 Stage 选择器 */}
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

          {/* 内联 Stage 选择器：显示已选阶段名或默认文字，选中态高亮 */}
          {(!isRecurring || hasSessions) && (
            <button
              type="button"
              onClick={() => setStageSelectorOpen(true)}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium transition-all active:scale-95 shrink-0',
                selectedStageConfig
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED]',
              )}
            >
              <Flag size={13} />
              {selectedStageConfig ? selectedStageConfig.id : '阶段'}
            </button>
          )}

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
              variant={input.trim() || hasAttachments ? 'primary' : 'secondary'}
              size="icon"
              className="shrink-0 rounded-full h-10 w-10"
              onClick={handleSend}
              disabled={(!input.trim() && !hasAttachments) || sending || isUploading}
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

      {/* 内联 Stage 选择器 Sheet */}
      <StageSelectorSheet
        open={stageSelectorOpen}
        stages={stages}
        currentStage={selectedStage ?? currentStage}
        onClose={() => setStageSelectorOpen(false)}
        onConfirm={handleStageConfirm}
      />

      <WorkflowSheet
        open={workflowSheetOpen}
        currentStage={currentWorkflowStage}
        selectedAction={selectedWorkflowAction}
        onClose={() => setWorkflowSheetOpen(false)}
        onSelect={(action) => {
          setSelectedWorkflowAction(action)
          if (action) setSelectedStage(null)
        }}
      />
    </div>
  )
}

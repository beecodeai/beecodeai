/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）+ 内联 Stage 选择器
 * Row 2: 附件预览区（图片缩略图 + 文件类型图标，紧凑内嵌）
 * Row 3: TipTap 编辑器（支持 @mention 内联 chip）
 * Row 4: 操作栏（图片/文件/数据源 左侧 / 发送 右侧）
 */

import {
  AtSign,
  Database,
  Flag,
  ImagePlus,
  Loader2,
  Paperclip,
  Play,
  Send,
  X,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import {
  getAttachmentMarkdown,
  getFileIcon,
  truncateName,
} from '@/components/tasks/attachment-utils.js'
import { StageSelectorSheet } from '@/components/tasks/stage-selector-sheet.js'
import { Button } from '@/components/ui'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { cn } from '@/lib/utils.js'
import { getClient } from '@/services/agent-client.js'
import type { AgentConfig } from '@/services/agent-store.js'
import type { StageConfig } from '@/services/stage-store.js'
import { type TaskDraftAttachment, useTaskDraftStore } from '@/services/task-draft-store.js'

interface TaskInputBarProps {
  taskId: string
  onSend: (content: string, stage?: string) => void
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
}: TaskInputBarProps) {
  const imageInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<MentionEditorRef>(null)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const [stageSelectorOpen, setStageSelectorOpen] = useState(false)
  const [dataSourcePickerOpen, setDataSourcePickerOpen] = useState(false)
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])

  // 选中的 Stage（用于本次评论，不立即生效）
  const [selectedStage, setSelectedStage] = useState<string | null>(null)

  // 拖拽状态（视觉反馈）
  const [isDragging, setIsDragging] = useState(false)
  const dragCounterRef = useRef(0)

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

  const handleInputChange = useCallback(
    (value: string) => {
      setDraft(taskId, value, attachments)
    },
    [taskId, attachments, setDraft],
  )

  const handlePickImage = useCallback(() => {
    imageInputRef.current?.click()
  }, [])

  const handlePickFile = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  /** 上传文件列表，返回新增的 TaskDraftAttachment[] */
  const uploadFiles = useCallback(async (files: File[]): Promise<TaskDraftAttachment[]> => {
    const client = getClient()
    if (!client) {
      console.error('[TaskInputBar] No SDK client')
      return []
    }

    const newAttachments: TaskDraftAttachment[] = []
    for (const file of files) {
      try {
        const result = await client.upload.upload(file)

        const isImage = file.type.startsWith('image/')
        const previewData = isImage
          ? await new Promise<string>((resolve) => {
              const reader = new FileReader()
              reader.onload = () => resolve(reader.result as string)
              reader.readAsDataURL(file)
            })
          : ''

        newAttachments.push({
          path: result.path,
          name: file.name,
          previewData,
          type: isImage ? 'image' : 'file',
        })
      } catch (err) {
        console.error('[TaskInputBar] Upload failed:', err)
      }
    }
    return newAttachments
  }, [])

  const handleImageChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (!files || files.length === 0) return

      const newAttachments = await uploadFiles(Array.from(files))
      if (newAttachments.length > 0) {
        setDraft(taskId, input, [...attachments, ...newAttachments])
      }

      if (imageInputRef.current) {
        imageInputRef.current.value = ''
      }
    },
    [taskId, input, attachments, setDraft, uploadFiles],
  )

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (!files || files.length === 0) return

      const newAttachments = await uploadFiles(Array.from(files))
      if (newAttachments.length > 0) {
        setDraft(taskId, input, [...attachments, ...newAttachments])
      }

      if (fileInputRef.current) {
        fileInputRef.current.value = ''
      }
    },
    [taskId, input, attachments, setDraft, uploadFiles],
  )

  const handleRemoveAttachment = useCallback(
    (path: string) => {
      setDraft(
        taskId,
        input,
        attachments.filter((att) => att.path !== path),
      )
    },
    [taskId, input, attachments, setDraft],
  )

  // ── 粘贴图片 ──
  const handlePaste = useCallback(
    async (e: React.ClipboardEvent) => {
      if (sending) return

      const items = e.clipboardData?.items
      if (!items) return

      // 收集剪贴板中的图片文件/数据
      const imageFiles: File[] = []
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) imageFiles.push(file)
        }
      }

      if (imageFiles.length === 0) return

      // 有图片：阻止默认行为（避免粘贴到编辑器），上传图片
      e.preventDefault()
      const newAttachments = await uploadFiles(imageFiles)
      if (newAttachments.length > 0) {
        setDraft(taskId, input, [...attachments, ...newAttachments])
      }
    },
    [taskId, input, attachments, setDraft, uploadFiles, sending],
  )

  // ── 拖拽上传 ──
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDragEnter = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      dragCounterRef.current++
      if (!sending && e.dataTransfer?.types.includes('Files')) {
        setIsDragging(true)
      }
    },
    [sending],
  )

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current--
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0
      setIsDragging(false)
    }
  }, [])

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragging(false)
      dragCounterRef.current = 0

      if (sending) return

      const files = e.dataTransfer?.files
      if (!files || files.length === 0) return

      // 处理所有拖放的文件
      const dropFiles = Array.from(files)
      const newAttachments = await uploadFiles(dropFiles)
      if (newAttachments.length > 0) {
        setDraft(taskId, input, [...attachments, ...newAttachments])
      }
    },
    [taskId, input, attachments, setDraft, uploadFiles, sending],
  )

  const handleSend = useCallback(() => {
    const text = input.trim()
    if (!text && attachments.length === 0) return
    if (sending) return

    const attachmentMd = getAttachmentMarkdown(
      attachments.map((att) => ({
        path: att.path,
        name: att.name,
        previewUrl: att.previewData,
        type: att.type,
      })),
    )
    const content = [text, attachmentMd].filter(Boolean).join('\n\n')

    onSend(content, selectedStage ?? undefined)
    clearDraft(taskId)
    setSelectedStage(null)
  }, [taskId, input, attachments, sending, selectedStage, onSend, clearDraft])

  const handleMentionPick = useCallback((item: PickerItem) => {
    editorRef.current?.insertMention(item.id)
  }, [])

  const handleTriggerMention = useCallback(() => {
    setMentionPickerOpen(true)
  }, [])

  // Fetch data sources for picker
  useEffect(() => {
    const client = getClient()
    if (!client) return
    client.dataSource
      .list()
      .then(setDataSources)
      .catch(() => {
        // Ignore errors
      })
  }, [])

  const handleDataSourcePick = useCallback(
    (item: PickerItem) => {
      const text = `[@${item.label}](mention://data-source/${item.id})`
      setDraft(taskId, input ? `${input} ${text}` : text, attachments)
    },
    [taskId, input, attachments, setDraft],
  )

  const dataSourcePickerItems: PickerItem[] = dataSources.map((ds) => ({
    id: ds.id,
    label: ds.name,
    subtitle: ds.description || undefined,
  }))

  const handleStageConfirm = useCallback(
    async (stageId: string | null) => {
      setSelectedStage(stageId)
      if (stageId && stageId !== selectedStage) {
        // 选择新 stage：填充 autoComment
        const stage = stages.find((s) => s.id === stageId)
        if (stage?.autoComment) {
          setDraft(taskId, stage.autoComment, attachments)
        }
      } else if (stageId === null) {
        // 清除 stage：同时清空编辑器中的 autoComment
        const prevStage = stages.find((s) => s.id === selectedStage)
        if (prevStage?.autoComment && input === prevStage.autoComment) {
          clearDraft(taskId)
        }
      }
    },
    [stages, taskId, attachments, setDraft, clearDraft, selectedStage, input],
  )

  const agentPickerItems: PickerItem[] = agents.map((agent) => ({
    id: agent.id,
    label: agent.id,
    subtitle: agent.providerId,
  }))

  // 当前选中的 Stage 配置
  const selectedStageConfig = useMemo(
    () => (selectedStage ? stages.find((s) => s.id === selectedStage) : null),
    [selectedStage, stages],
  )

  // Placeholder: 优先用选中 stage 的 autoComment，否则用默认文本
  const placeholder = selectedStageConfig?.autoComment ?? '输入指令...'

  const hasAttachments = attachments.length > 0

  return (
    <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}>
      {/* Hidden file inputs */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleImageChange}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Floating card */}
      <div
        className="relative mx-0 mb-0 bg-white rounded-t-2xl"
        style={{
          boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
        }}
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* 拖拽视觉反馈：蓝色边框 + 半透明遮罩 */}
        {isDragging && (
          <div className="absolute inset-0 z-50 rounded-t-2xl border-2 border-primary border-dashed bg-primary/10 flex items-center justify-center gap-2 pointer-events-none">
            <span className="text-[15px] font-medium text-primary">释放以添加图片或文件</span>
          </div>
        )}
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
          {(!isRecurring || hasSessions) && (
            <button
              type="button"
              onClick={() => setMentionPickerOpen(true)}
              disabled={sending}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
            >
              <AtSign size={13} />
              智能体
            </button>
          )}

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

        {/* Row 2: Attachment preview strip (images + files, compact, inline) */}
        {hasAttachments && (
          <>
            <div className="flex items-center gap-2 px-4 pt-3 pb-1 overflow-x-auto">
              {attachments.map((att) =>
                att.type === 'image' ? (
                  <div key={att.path} className="relative shrink-0 group">
                    <img
                      src={att.previewData}
                      alt={att.name}
                      className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
                    />
                    <button
                      type="button"
                      onClick={() => handleRemoveAttachment(att.path)}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm"
                    >
                      <X size={10} />
                    </button>
                  </div>
                ) : (
                  <div key={att.path} className="relative shrink-0 group">
                    <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] flex flex-col items-center justify-center gap-0.5 overflow-hidden">
                      {(() => {
                        const Icon = getFileIcon(att.name)
                        return <Icon size={22} className="text-[#999]" />
                      })()}
                      <span className="text-[10px] text-[#666] leading-tight px-1 text-center truncate w-full">
                        {truncateName(att.name)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveAttachment(att.path)}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm"
                    >
                      <X size={10} />
                    </button>
                  </div>
                ),
              )}
            </div>
            <div className="mx-4 mt-1 h-px bg-[#F0F0F0]" />
          </>
        )}

        {/* Row 3: TipTap editor with mention support */}
        <div className="px-4 pt-3 pb-1">
          <MentionEditor
            ref={editorRef}
            content={input}
            onChange={handleInputChange}
            onTriggerMention={handleTriggerMention}
            placeholder={placeholder}
            disabled={sending}
          />
        </div>

        {/* Row 4: Bottom action bar */}
        <div className="flex items-center justify-between px-4 pb-3 pt-1">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handlePickImage}
              disabled={sending}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="添加图片"
            >
              <ImagePlus size={20} />
            </button>
            <button
              type="button"
              onClick={handlePickFile}
              disabled={sending}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="添加文件"
            >
              <Paperclip size={20} />
            </button>
            <button
              type="button"
              onClick={() => setDataSourcePickerOpen(true)}
              disabled={sending}
              className="inline-flex items-center justify-center w-9 h-9 rounded-full text-[#999] hover:text-[#333] hover:bg-[#F5F5F5] active:scale-95 transition-all disabled:opacity-50"
              title="引用数据源"
            >
              <Database size={20} />
            </button>
          </div>
          <Button
            variant={input.trim() || hasAttachments ? 'primary' : 'secondary'}
            size="icon"
            className="shrink-0 rounded-full h-10 w-10"
            onClick={handleSend}
            disabled={(!input.trim() && !hasAttachments) || sending}
            title="发送"
          >
            {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          </Button>
        </div>
      </div>

      {/* Agent Mention Picker */}
      <PickerModal
        visible={mentionPickerOpen}
        title="@ Agent"
        items={agentPickerItems}
        onSelect={handleMentionPick}
        onClose={() => setMentionPickerOpen(false)}
        emptyText="暂无 Agent"
      />

      {/* 内联 Stage 选择器 Sheet */}
      <StageSelectorSheet
        open={stageSelectorOpen}
        stages={stages}
        currentStage={selectedStage ?? currentStage}
        onClose={() => setStageSelectorOpen(false)}
        onConfirm={handleStageConfirm}
      />

      {/* Data Source Picker */}
      <PickerModal
        visible={dataSourcePickerOpen}
        title="引用数据源"
        items={dataSourcePickerItems}
        onSelect={handleDataSourcePick}
        onClose={() => setDataSourcePickerOpen(false)}
        emptyText="暂无数据源"
      />
    </div>
  )
}

/**
 * TaskInputBar — 底部输入区域（浮动卡片布局，对齐 ChatInputBar）
 *
 * 整体：白色圆角卡片 + 投影，视觉上是一个整体
 * Row 1: 快捷操作药丸（分配 Agent / 关闭任务）
 * Row 2: 图片预览区（有图片才显示，紧凑内嵌）
 * Row 3: TipTap 编辑器（支持 @mention 内联 chip）
 * Row 4: 操作栏（📎 + @ 左侧 / 发送 右侧）
 */

import { AtSign, Flag, ImagePlus, Loader2, Play, Send, X, XCircle } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { getAttachmentMarkdown } from '@/components/tasks/image-upload.js'
import { Button } from '@/components/ui'
import { getClient } from '@/services/agent-client.js'
import type { AgentConfig } from '@/services/agent-store.js'
import { type TaskDraftImage, useTaskDraftStore } from '@/services/task-draft-store.js'

interface TaskInputBarProps {
  taskId: string
  onSend: (content: string) => void
  onCloseTask: () => void
  onPermanentCloseTask?: () => void
  onReopenTask: () => void
  onTrigger?: () => void
  onStageClick?: () => void
  sending: boolean
  isClosed: boolean
  isRecurring?: boolean
  hasSessions?: boolean
  /** 触发中（API 调用中） */
  triggering?: boolean
  agents?: AgentConfig[]
}

export function TaskInputBar({
  taskId,
  onSend,
  onCloseTask,
  onPermanentCloseTask,
  onReopenTask,
  onTrigger,
  onStageClick,
  sending,
  isClosed,
  isRecurring = false,
  hasSessions = false,
  triggering = false,
  agents = [],
}: TaskInputBarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<MentionEditorRef>(null)
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)

  // 草稿 store
  const draftSelector = useCallback(
    (s: { drafts: Record<string, { text: string; images: TaskDraftImage[] }> }) => s.drafts[taskId],
    [taskId],
  )
  const draftData = useTaskDraftStore(draftSelector)
  const input = draftData?.text ?? ''
  const images = draftData?.images ?? []
  const { setDraft, clearDraft } = useTaskDraftStore.getState()

  const handleInputChange = useCallback(
    (value: string) => {
      setDraft(taskId, value, images)
    },
    [taskId, images, setDraft],
  )

  const handlePickImage = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (!files || files.length === 0) return

      const client = getClient()
      if (!client) {
        console.error('[TaskInputBar] No SDK client')
        return
      }

      const newImages: TaskDraftImage[] = []
      for (const file of Array.from(files)) {
        try {
          const result = await client.upload.uploadImage(file)
          const previewData = await new Promise<string>((resolve) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result as string)
            reader.readAsDataURL(file)
          })
          newImages.push({
            path: result.path,
            name: file.name,
            previewData,
          })
        } catch (err) {
          console.error('[TaskInputBar] Upload failed:', err)
        }
      }

      if (newImages.length > 0) {
        setDraft(taskId, input, [...images, ...newImages])
      }

      if (fileInputRef.current) {
        fileInputRef.current.value = ''
      }
    },
    [taskId, input, images, setDraft],
  )

  const handleRemoveImage = useCallback(
    (path: string) => {
      setDraft(
        taskId,
        input,
        images.filter((img) => img.path !== path),
      )
    },
    [taskId, input, images, setDraft],
  )

  const handleSend = useCallback(() => {
    const text = input.trim()
    if (!text && images.length === 0) return
    if (sending) return

    const attachmentMd = getAttachmentMarkdown(
      images.map((img) => ({
        path: img.path,
        name: img.name,
        previewUrl: img.previewData,
      })),
    )
    const content = [text, attachmentMd].filter(Boolean).join('\n\n')

    onSend(content)
    clearDraft(taskId)
  }, [taskId, input, images, sending, onSend, clearDraft])

  const handleMentionPick = useCallback((item: PickerItem) => {
    editorRef.current?.insertMention(item.id)
  }, [])

  const handleTriggerMention = useCallback(() => {
    setMentionPickerOpen(true)
  }, [])

  const agentPickerItems: PickerItem[] = agents.map((agent) => ({
    id: agent.id,
    label: agent.id,
    subtitle: agent.providerId,
  }))

  const hasImages = images.length > 0

  return (
    <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}>
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Floating card */}
      <div
        className="mx-0 mb-0 bg-white rounded-t-2xl"
        style={{
          boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
        }}
      >
        {/* Row 1: Quick action pills */}
        <div className="flex items-center gap-2 px-4 pt-3 pb-2">
          {/* 重复任务空闲：只有执行按钮 */}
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

          {/* 重复任务执行中 或 普通任务：分配 Agent（@ 图标，触发 mention picker） */}
          {(!isRecurring || hasSessions) && !isClosed && (
            <button
              type="button"
              onClick={() => setMentionPickerOpen(true)}
              disabled={sending}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all disabled:opacity-50"
            >
              <AtSign size={13} />
              分配 Agent
            </button>
          )}

          {/* 阶段选择按钮：Flag 图标 + 文字 */}
          {(!isRecurring || hasSessions) && !isClosed && (
            <button
              type="button"
              onClick={onStageClick}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all"
            >
              <Flag size={13} />
              当前阶段
            </button>
          )}

          {/* 关闭/重新打开按钮 */}
          {isClosed ? (
            <button
              type="button"
              onClick={onReopenTask}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all"
            >
              重新打开
            </button>
          ) : (
            /* 重复任务执行中 或 普通任务：显示关闭按钮 */
            (!isRecurring || hasSessions) && (
              <>
                <button
                  type="button"
                  onClick={onCloseTask}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#DC3545] hover:bg-[#FDE8E8] active:scale-95 transition-all"
                >
                  <XCircle size={13} />
                  关闭任务
                </button>
                {/* 重复任务额外显示永久关闭按钮 */}
                {isRecurring && onPermanentCloseTask && (
                  <button
                    type="button"
                    onClick={onPermanentCloseTask}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[14px] font-medium bg-[#F5F5F5] text-[#FF6B6B] hover:bg-[#FDE8E8] active:scale-95 transition-all"
                  >
                    <XCircle size={13} />
                    永久关闭
                  </button>
                )}
              </>
            )
          )}
        </div>

        {/* Separator */}
        <div className="mx-4 h-px bg-[#F0F0F0]" />

        {/* Row 2: Image preview strip (compact, inline) */}
        {hasImages && (
          <>
            <div className="flex items-center gap-2 px-4 pt-3 pb-1 overflow-x-auto">
              {images.map((img) => (
                <div key={img.path} className="relative shrink-0 group">
                  <img
                    src={img.previewData}
                    alt={img.name}
                    className="w-16 h-16 object-cover rounded-xl border border-[#F0F0F0]"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveImage(img.path)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-[#333] text-white flex items-center justify-center shadow-sm"
                  >
                    <X size={10} />
                  </button>
                </div>
              ))}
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
            placeholder="输入指令..."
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
          </div>
          <Button
            variant={input.trim() || hasImages ? 'primary' : 'secondary'}
            size="icon"
            className="shrink-0 rounded-full h-10 w-10"
            onClick={handleSend}
            disabled={(!input.trim() && !hasImages) || sending}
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
    </div>
  )
}

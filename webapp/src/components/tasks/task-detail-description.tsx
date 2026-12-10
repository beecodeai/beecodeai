/**
 * TaskDetailDescription — 任务描述展示与整页编辑。
 *
 * 待办任务可在整页层编辑描述（含上传、图片预览与标注）；进行中 / 已关闭只读展示。
 */
import { Pencil } from 'lucide-react'
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer.js'
import { ImageAnnotation } from '@/components/tasks/image-annotation.js'
import { ImageAnnotationActions } from '@/components/tasks/image-annotation-actions.js'
import { Separator } from '@/components/tasks/task-detail-rows.js'
import {
  TaskMessageEditor,
  type TaskMessageEditorRef,
} from '@/components/tasks/task-message-editor.js'
import { useImageAnnotation } from '@/components/tasks/use-image-annotation.js'
import { Button } from '@/components/ui'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { Modal } from '@/components/ui/modal'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { errorText } from '@/lib/sdk'
import { useTaskStore } from '@/services/task-store'

interface TaskDetailDescriptionProps {
  task: TaskConfig
  /** 待办任务可编辑；进行中 / 已关闭只读。 */
  editable: boolean
  /** 描述上传 / mention 的归属，随定义卡的代码库选择变化。 */
  repoId: number | null
  teamId: number
}

export function TaskDetailDescription({
  task,
  editable,
  repoId,
  teamId,
}: TaskDetailDescriptionProps) {
  const [description, setDescription] = useState(task.description ?? '')
  const [isUploading, setIsUploading] = useState(false)
  const [descriptionOpen, setDescriptionOpen] = useState(false)
  const [descriptionDraft, setDescriptionDraft] = useState('')
  const [descriptionSaving, setDescriptionSaving] = useState(false)
  const [descriptionDiscardOpen, setDescriptionDiscardOpen] = useState(false)
  const [previewTarget, setPreviewTarget] = useState<AttachmentPreviewTarget | null>(null)
  const descriptionEditorRef = useRef<TaskMessageEditorRef>(null)
  const annotation = useImageAnnotation(descriptionEditorRef)
  const updateTask = useTaskStore((state) => state.updateTask)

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

  return (
    <>
      {editable ? (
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
      ) : (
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
      )}
      <Separator />

      <FullscreenSheet
        open={descriptionOpen}
        onClose={requestDescriptionClose}
        variant="form"
        title="编辑描述"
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
          onInlineImageAnnotate={annotation.openFromNode}
          fillHeight
        />
      </FullscreenSheet>

      <AttachmentPreviewDialog target={previewTarget} onClose={() => setPreviewTarget(null)} />

      {annotation.target && (
        // 描述编辑是 Radix Modal，打开时 body 被设为 pointer-events:none；标注层挂在弹层内容之外，
        // 必须自己恢复 pointer-events，否则画布和「完成」在真机、桌面上都点不动。
        <div className="pointer-events-auto fixed inset-0 z-[70] bg-white">
          <div className="absolute inset-x-0 bottom-0 top-0 flex flex-col">
            <div className="relative min-h-0 flex-1">
              <ImageAnnotation
                ref={annotation.annotationRef}
                src={annotation.target.src}
                title={annotation.target.name || '图片'}
                onClose={annotation.cancel}
                onStrokeCountChange={annotation.setStrokes}
              />
            </div>
            <div
              className="shrink-0 border-t border-border bg-white px-4 py-2"
              style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}
            >
              <ImageAnnotationActions
                strokes={annotation.strokes}
                saving={annotation.saving}
                onUndo={() => annotation.setStrokes(annotation.annotationRef.current?.undo() ?? 0)}
                onDone={() => void annotation.done()}
              />
            </div>
          </div>
        </div>
      )}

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
    </>
  )
}

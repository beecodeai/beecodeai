/**
 * 从文本编辑器打开整页标注页的共用流程（评论输入栏 / 任务描述编辑界面）。
 *
 * 负责：记录待标注图（新建或已有节点）、画布撤销计数、完成时合成标注图并替换节点、
 * 取消时撤回本次新建节点。UI 由调用方渲染（ImageAnnotation + 各自的工具栏）。
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { annotatedFileName } from './attachment-utils'
import type { ImageAnnotationHandle } from './image-annotation'
import type { TaskMessageEditorRef } from './task-message-editor'

export interface InlineAnnotationState {
  key: string
  src: string
  name: string
  /** 截图链路插入的占位图，完成时先上传原图。 */
  pending: boolean
  /** 本次新建的节点（取消时撤回）。 */
  created: boolean
}

export function useInlineImageAnnotation(editorRef: RefObject<TaskMessageEditorRef | null>) {
  const annotationRef = useRef<ImageAnnotationHandle>(null)
  const saveControllerRef = useRef<AbortController | null>(null)
  const [annotation, setAnnotation] = useState<InlineAnnotationState | null>(null)
  const [strokes, setStrokes] = useState(0)
  const [saving, setSaving] = useState(false)

  const finish = useCallback(() => {
    setAnnotation(null)
    setStrokes(0)
  }, [])

  const open = useCallback((item: InlineAnnotationState) => {
    setStrokes(0)
    setAnnotation(item)
  }, [])

  const cancel = useCallback(() => {
    saveControllerRef.current?.abort()
    if (annotation?.created && annotation.key) {
      editorRef.current?.removeAttachment(annotation.key)
    }
    finish()
  }, [annotation, editorRef, finish])

  const done = useCallback(async () => {
    if (!annotation || saving) return
    const controller = new AbortController()
    saveControllerRef.current = controller
    setSaving(true)
    try {
      if (strokes === 0) {
        if (annotation.pending) {
          const ok = await editorRef.current?.uploadPendingImage(annotation.key, controller.signal)
          if (controller.signal.aborted) return
          if (ok) finish()
          return
        }
        finish()
        return
      }
      const blob = await annotationRef.current?.toBlob()
      if (controller.signal.aborted) return
      if (!blob) {
        toast.error('标注图生成失败')
        return
      }
      const file = new File([blob], annotatedFileName(annotation.name), { type: 'image/jpeg' })
      const ok = await editorRef.current?.replaceInlineImage(
        annotation.key,
        file,
        controller.signal,
      )
      if (controller.signal.aborted) return
      if (ok) finish()
    } finally {
      if (saveControllerRef.current === controller) saveControllerRef.current = null
      setSaving(false)
    }
  }, [annotation, saving, strokes, editorRef, finish])

  useEffect(() => () => saveControllerRef.current?.abort(), [])

  return {
    annotation,
    strokes,
    setStrokes,
    saving,
    annotationRef,
    open,
    cancel,
    done,
  }
}

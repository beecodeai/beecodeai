/**
 * 内联图片标注的状态机。
 *
 * 任务评论输入区和创建任务层共用：图片节点 → 标注页 → 「-标注」新附件替换节点。
 * 界面外壳不在这里：评论把操作行放进输入卡头部，创建层放进整屏标注页底部；
 * 这里只负责「打开的是哪张图、有没有笔画、保存中、取消要不要删节点」。
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { hasVisibleDialog } from '@/utils/visible-dialog'
import { annotatedFileName } from './attachment-utils'
import type { ImageAnnotationHandle } from './image-annotation'
import type { TaskMessageEditorRef } from './task-message-editor'

export interface InlineAnnotationTarget {
  key: string
  src: string
  name: string
  /** 截图 pending：只显示本地图，还没上传 */
  pending: boolean
  /** 本次标注新建的节点：取消时撤回；原来就有的节点不删 */
  created: boolean
}

export function useImageAnnotation(editorRef: RefObject<TaskMessageEditorRef | null>) {
  const annotationRef = useRef<ImageAnnotationHandle>(null)
  const [target, setTarget] = useState<InlineAnnotationTarget | null>(null)
  const [strokes, setStrokes] = useState(0)
  const [saving, setSaving] = useState(false)
  // 保存中也要能挡住同一 tick 内的第二次点击：按钮 disabled 要等下一次渲染才生效，
  // 快速双击「完成」会上传两张标注图、后一张把前一张顶掉。
  const savingRef = useRef(false)
  const saveControllerRef = useRef<AbortController | null>(null)

  /** 成功提交 / 删除后退出标注，不删节点 */
  const finish = useCallback(() => {
    setTarget(null)
    setStrokes(0)
  }, [])

  /**
   * 关闭 / 取消：用户随时可以关，不拦；在途保存一起中止。
   * 本次新建的节点撤回；原来就有的节点保留。
   */
  const cancel = useCallback(() => {
    saveControllerRef.current?.abort()
    if (target?.created && target.key) {
      editorRef.current?.removeAttachment(target.key)
    }
    finish()
  }, [editorRef, target, finish])

  /** 点正文里的图：直接进标注（和评论输入区一致） */
  const openFromNode = useCallback((item: { key: string; src: string; name: string }) => {
    setStrokes(0)
    setTarget({ ...item, pending: false, created: false })
  }, [])

  /** 截图刚插入的 pending 图：只显示本地图，完成标注后再上传 */
  const openPending = useCallback((item: { key: string; src: string; name: string }) => {
    setStrokes(0)
    setTarget({ ...item, pending: true, created: true })
  }, [])

  /** 预览里的「图片标注」：先把图落进正文（已有同一引用就复用），再标注 */
  const openFromPreview = useCallback(
    (item: { src: string; name: string; ref?: string }) => {
      const ensured = item.ref
        ? editorRef.current?.ensureReadyImage(item.ref, item.name, item.src)
        : null
      if (!ensured) {
        // 菜单只对带 canonical 引用的托管图开放；这里兜底，避免打开一个没有节点的标注页
        toast.error('这张图暂时不能标注，请重试')
        return
      }
      setStrokes(0)
      setTarget({
        key: ensured.key,
        src: item.src,
        name: item.name,
        pending: false,
        created: ensured.created,
      })
    },
    [editorRef],
  )

  /** 输入框里的节点被删（X 或退格）：标注没有对象了，直接关；在途保存中止 */
  const handleNodeRemoved = useCallback(
    (key: string) => {
      if (target?.key !== key) return
      saveControllerRef.current?.abort()
      finish()
    },
    [target, finish],
  )

  const done = useCallback(async () => {
    if (!target || savingRef.current) return
    // 先进入「保存中」再干活：合成一张 2K 图在低端 WebView 上有几百毫秒，
    // 状态放到后面会让按钮看起来没反应。
    savingRef.current = true
    const controller = new AbortController()
    saveControllerRef.current = controller
    setSaving(true)
    try {
      if (strokes === 0) {
        if (target.pending) {
          const ok = await editorRef.current?.uploadPendingImage(target.key, controller.signal)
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
        // 原因由 toBlob 内部记（图没解码 / 没 context / 编码失败各一行），这里只给用户提示，
        // 避免同一次失败在两处各写一半、日志里对不上号
        toast.error('标注图生成失败')
        return
      }
      // 标注图是新附件：名字带 -标注，再标注递增（-标注2 / -标注3）。
      // 沿用原名会让新旧两个附件同名，Agent 会当成同一张图。
      const file = new File([blob], annotatedFileName(target.name), { type: 'image/jpeg' })
      const ok = await editorRef.current?.replaceInlineImage(target.key, file, controller.signal)
      if (controller.signal.aborted) return
      if (ok) finish()
    } finally {
      if (saveControllerRef.current === controller) {
        saveControllerRef.current = null
      }
      savingRef.current = false
      setSaving(false)
    }
  }, [target, strokes, editorRef, finish])

  // 标注页在最上层：Esc 先关标注，别让下面的预览 / 弹层把整层一起关掉。
  // 用 capture 抢在 window keydown 之前；缩放比例菜单等弹层开着时只关弹层。
  useEffect(() => {
    if (!target) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      if (hasVisibleDialog()) return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [target, cancel])

  // 组件卸载时中止标注保存，避免 detached 编辑器收到结果
  useEffect(() => () => saveControllerRef.current?.abort(), [])

  return {
    target,
    strokes,
    setStrokes,
    saving,
    annotationRef,
    openFromNode,
    openPending,
    openFromPreview,
    handleNodeRemoved,
    cancel,
    done,
  }
}

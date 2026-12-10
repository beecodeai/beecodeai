/**
 * 内联附件上传状态机（单个编辑器实例）。
 *
 * 编辑器里的占位只活在编辑器实例里，上传登记表在模块级（inline-attachment-upload-store）：
 * 这个 hook 把两者接起来 —— 挂载时把在途 / 失败条目按原位置插回，卸载后上传继续；
 * 同时提供图片节点的插入、pending 图上传、标注图替换、删除这些叶子动作给 ref 调用方。
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types.js'
import type { MentionEditorRef } from '@/components/mention-editor.js'
import { readImagePreview } from '@/components/tasks/attachment-utils.js'
import type {
  InlineAttachmentActions,
  InlineAttachmentPreviewItem,
} from '@/components/tasks/inline-attachment-extensions.js'
import type { InlineUploadEntry } from '@/components/tasks/inline-attachment-upload-store.js'
import {
  bindInlineEditor,
  dropInlineEntry,
  hasInlineEntry,
  type InlineUploadSnapshot,
  prepareInlineGroup,
  readInlineGroup,
  registerInlineUpload,
  releaseInlineGroupEditor,
  removeInlineEntry,
  restoreMissingInlineEntries,
  setInlineAnchor,
  setInlinePreview,
  startInlineUpload,
  subscribeInlineGroup,
} from '@/components/tasks/inline-attachment-upload-store.js'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentTooLargeMessage,
} from '@/lib/sdk/modules/attachment.js'
import { getClient } from '@/services/agent-client.js'
import { openFileRef } from '@/utils/open-file-ref'
import {
  type AnnotationUploadContext,
  replaceInlineImageWithAnnotated,
  uploadPendingInlineImage,
} from './inline-attachment-annotation-upload.js'
import {
  attachmentLimitError,
  ingestInlineFiles,
  splitInlineAcceptable,
  toPlaceholder,
} from './inline-attachment-pipeline.js'
import { createPastedTextAttachment } from './long-text-paste.js'

export interface InlineAttachmentUploadsOptions {
  /** 编辑器实例（由 TaskMessageEditor 持有，大文件队列也要用） */
  editorRef: RefObject<MentionEditorRef | null>
  taskId?: number
  /** 正文：只当「正文被重设过」的触发信号，补插逻辑本身不读它 */
  text: string
  /** 卸载时不中止上传（创建层 / 任务评论离开页面后仍在后台传） */
  persistUploads: boolean
  /** 内联附件的分组键（评论 / 创建层 / 编辑页各一组） */
  uploadCacheKey?: string
  /** 插入引用 / 附件后把焦点交还编辑器 */
  focusAfterInsert: boolean
  /** 标注页开着：不接图片点击 */
  annotating: boolean
  /** 点草稿里的内联图：交给标注页（不传则走普通预览） */
  onInlineImageAnnotate?: (item: { key: string; src: string; name: string }) => void
  /** 输入框里正在标注的图被删除（退格 / ✕）：通知上层关闭标注 */
  onInlineImageRemoved?: (key: string) => void
  /** 点内联项时打开预览 */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
  /** 长文本粘贴自动转附件；所有输入区默认开启 */
  longTextPaste?: boolean
}

/**
 * 编辑器能提供的最小绑定：插占位 / 改节点 / 删节点。
 *
 * 只在这一层做映射：登记表认 InlineUploadEntry，编辑器认节点 attrs；三处恢复路径共用，
 * 避免各写一份映射漂移。
 */
function createEditorBinding(getEditor: () => MentionEditorRef | null) {
  return {
    insertPlaceholders: (entries: InlineUploadEntry[], options: { atAnchor: number }) => {
      getEditor()?.insertAttachmentPlaceholders(entries.map(toPlaceholder), options)
    },
    updateAttachment: (key: string, patch: Record<string, unknown>) => {
      getEditor()?.updateAttachment(key, patch)
    },
    removeAttachment: (key: string) => {
      getEditor()?.removeAttachment?.(key)
    },
  }
}

export function useInlineAttachmentUploads({
  editorRef,
  taskId,
  text,
  persistUploads,
  uploadCacheKey,
  focusAfterInsert,
  annotating,
  onInlineImageAnnotate,
  onInlineImageRemoved,
  onAttachmentPreview,
  longTextPaste = true,
}: InlineAttachmentUploadsOptions) {
  const getEditor = useCallback(() => editorRef.current, [editorRef])

  // ── 内联附件：上传登记表（模块级，按草稿键分组；三处输入区共用）──
  const inlineActionsRef = useRef<InlineAttachmentActions | null>(null)
  // 标注替换期间：节点正在换图，别让对账插件把它判成「对不上上传表」
  const replacingKeysRef = useRef(new Set<string>())
  // 只显示本地预览、还没上传的图（截图 → 标注期间）：File 留在这里，完成标注时才上传
  const pendingFilesRef = useRef(new Map<string, File>())
  const [pendingRenderCount, setPendingRenderCount] = useState(0)
  const inlineGroupKey = uploadCacheKey ?? `comment:anon:${taskId ?? 'local'}`
  const [inlineSnapshot, setInlineSnapshot] = useState<InlineUploadSnapshot>({
    entries: [],
    uploading: 0,
    failed: 0,
  })
  // 点开的上传详情层：进度 / 原始错误 + 取消 / 重试 / 移除
  // 同时记节点上的文件名：登记表里没有这一项时（撤销恢复的旧占位）兜底显示
  const [detailTarget, setDetailTarget] = useState<{ key: string; name: string } | null>(null)
  // 分类 / 解码探测是 async 的：占位还没插进去前也要算「上传中」，否则发送快捷键会抢跑。
  const [inlinePreparing, setInlinePreparing] = useState(0)

  // 登记表订阅：上传中 / 失败的数量决定是否挡住发送，也决定要不要显示占位
  useEffect(() => {
    prepareInlineGroup(inlineGroupKey, { persist: persistUploads, taskId })
    const sync = () => setInlineSnapshot(readInlineGroup(inlineGroupKey))
    sync()
    return subscribeInlineGroup(inlineGroupKey, sync)
  }, [inlineGroupKey, persistUploads, taskId])

  // 编辑器挂载后把在途 / 失败 / 待接走的条目按原位置插回来
  // biome-ignore lint/correctness/useExhaustiveDependencies: editorRef 是稳定 ref，挂载那一刻读一次当前实例
  useEffect(() => {
    if (!editorRef.current) return
    const unbind = bindInlineEditor(inlineGroupKey, createEditorBinding(getEditor))
    return () => {
      unbind()
      releaseInlineGroupEditor(inlineGroupKey)
    }
  }, [getEditor, inlineGroupKey])

  // 正文异步到位（草稿水合 / 切换任务）时编辑器会重设内容，占位会跟着消失：
  // 这里把登记表里还缺的条目补回去，不会重复插已经存在的。
  // biome-ignore lint/correctness/useExhaustiveDependencies: text 只当「正文被重设过」的触发信号，补插逻辑本身不读它
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    // 编辑器实现没有查询能力时不补插：宁可少插一次，也不能重复插
    if (typeof editor.getAttachment !== 'function') return
    restoreMissingInlineEntries(
      inlineGroupKey,
      createEditorBinding(getEditor),
      (entryKey) => editor.getAttachment(entryKey) !== null,
    )
  }, [text, getEditor, inlineGroupKey])

  /**
   * 小附件：先登记、再插占位、最后上传。
   *
   * 顺序不能反——对账插件在插入那次事务里就会检查「uploading 但登记表没有 → 标失败」。
   * 占位插好后用户就能继续打字；上传并发、进度、失败都交给登记表。
   */
  const uploadInline = useCallback(
    async (files: File[], options?: { original?: boolean; displayName?: string }) => {
      if (files.length === 0) return []
      if (!getClient()) {
        toast.error('上传服务未就绪，请稍后重试')
        return []
      }
      if (!getEditor()) {
        toast.error('输入区未就绪，请稍后重试')
        return []
      }
      const original = options?.original === true
      const { accepted, oversized } = splitInlineAcceptable(files, original)
      if (oversized.length > 0) toast.error(attachmentLimitError(oversized))
      if (accepted.length === 0) return []

      setInlinePreparing((count) => count + 1)
      try {
        const { compressionFailed, entries } = await ingestInlineFiles({
          files: accepted,
          original,
          displayName: options?.displayName,
          groupKey: inlineGroupKey,
          getEditor,
          focusAfterInsert,
        })
        if (compressionFailed) toast.error('部分图片压缩失败，已上传原图')
        return entries.map((entry) => entry.key)
      } finally {
        setInlinePreparing((count) => count - 1)
      }
    },
    [focusAfterInsert, getEditor, inlineGroupKey],
  )

  /**
   * 长文本粘贴：生成 .md 附件并插入正文。
   *
   * 标题用 extractTaskTitle 从粘贴文本提取；节点展示标题，服务端文件名是 标题.md。
   * 返回 true 表示已拦截（ProseMirror 不再插入原文）；false 交给默认粘贴。
   */
  const handleLongTextPaste = useCallback(
    (text: string): boolean => {
      const editor = getEditor()
      if (!editor || !getClient()) return false
      if (new TextEncoder().encode(text).length > ATTACHMENT_UPLOAD_MAX_BYTES) return false
      const { file, displayName } = createPastedTextAttachment(text)
      // 先写一行再粘贴时，链接要独立成行：任务标题才能稳定取第一行
      editor.ensureLongTextPasteSeparator()
      void uploadInline([file], { displayName }).then((keys) => {
        const key = keys[0]
        if (!key) return
        toast.info('长文本已转为附件', {
          action: {
            label: '粘贴为文本',
            onClick: () => editorRef.current?.replaceAttachmentWithText(key, text),
          },
        })
      })
      return true
    },
    [editorRef, getEditor, uploadInline],
  )

  /** 插入一张图片占位并后台上传；返回节点 key（占位已插入），失败返回 null */
  const insertImageAndUpload = useCallback(
    (file: File, preview?: string): string | null => {
      const editor = getEditor()
      const client = getClient()
      if (!editor || !client) {
        toast.error('输入区未就绪，请稍后重试')
        return null
      }
      if (file.size > ATTACHMENT_UPLOAD_MAX_BYTES) {
        toast.error(attachmentTooLargeMessage())
        return null
      }
      const entry = registerInlineUpload(inlineGroupKey, {
        name: file.name,
        type: 'image',
        file,
        preview: preview ?? null,
      })
      // 截图后马上进标注页：不抢焦点，否则键盘会把内容区压小
      editor.insertAttachmentPlaceholders([toPlaceholder(entry)], { focus: false })
      if (!preview) {
        // 调用方（截图入口）已经为同一张图读过 dataURL 时直接复用，不再读第二遍
        void readImagePreview(file).then((next) => {
          if (!next) return
          setInlinePreview(inlineGroupKey, entry.key, next)
          getEditor()?.updateAttachment(entry.key, { preview: next })
        })
      }
      startInlineUpload(inlineGroupKey, entry.key)
      return entry.key
    },
    [getEditor, inlineGroupKey],
  )

  /** 只显示本地预览的图（截图 → 标注期间）：先不上传，完成标注后再传 */
  const insertPendingImage = useCallback(
    (file: File, preview?: string): string | null => {
      const editor = getEditor()
      if (!editor) {
        toast.error('输入区未就绪，请稍后重试')
        return null
      }
      if (file.size > ATTACHMENT_UPLOAD_MAX_BYTES) {
        toast.error(attachmentTooLargeMessage())
        return null
      }
      const key = `inline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      pendingFilesRef.current.set(key, file)
      setPendingRenderCount(pendingFilesRef.current.size)
      // 插在末尾：标注页关掉后图就在正文最后
      editor.insertAttachmentPlaceholders(
        [{ key, name: file.name, type: 'image', preview: preview ?? null, status: 'pending' }],
        { focus: false, atEnd: true },
      )
      if (!preview) {
        // 调用方（截图入口）已经为同一张图读过 dataURL 时直接复用，不再读第二遍
        void readImagePreview(file).then((next) => {
          if (!next) return
          getEditor()?.updateAttachment(key, { preview: next })
        })
      }
      return key
    },
    [getEditor],
  )

  /** 按 canonical 引用插入一张已就绪的图片节点（预览入口），不上传 */
  const insertReadyImage = useCallback(
    (ref: string, name: string, preview?: string): string | null => {
      const editor = getEditor()
      if (!editor) {
        toast.error('输入区未就绪，请稍后重试')
        return null
      }
      const key = `inline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      editor.insertAttachmentPlaceholders(
        [
          {
            key,
            name,
            type: 'image',
            preview: preview ?? null,
            status: 'ready',
            src: ref,
            sourceRef: ref,
          },
        ],
        { focus: false, atEnd: true },
      )
      return key
    },
    [getEditor],
  )

  /** 预览入口：已有同一 canonical 引用的图就复用，否则插入 */
  const ensureReadyImage = useCallback(
    (ref: string, name: string, preview?: string): { key: string; created: boolean } | null => {
      const editor = getEditor()
      if (!editor) {
        toast.error('输入区未就绪，请稍后重试')
        return null
      }
      const existing = editor.findAttachmentKeyBySrc(ref)
      // 复用已有节点时不要改 name / preview：它可能已经是上一次的标注图，
      // 改回原图会让缩略图和评论里的实际附件不一致。
      if (existing) return { key: existing, created: false }
      const key = insertReadyImage(ref, name, preview)
      return key ? { key, created: true } : null
    },
    [getEditor, insertReadyImage],
  )

  /** 标注页两个上传请求的依赖（pending 文件表 + 节点写回） */
  const annotationUploadContext = useCallback(
    (): AnnotationUploadContext => ({
      taskId,
      groupKey: inlineGroupKey,
      pendingFiles: pendingFilesRef.current,
      getEditor,
      setPendingCount: setPendingRenderCount,
    }),
    [getEditor, inlineGroupKey, taskId],
  )

  /** pending 图上传原图（没画标注直接完成）；成功返回 true */
  const uploadPendingImage = useCallback(
    (key: string, signal?: AbortSignal): Promise<boolean> =>
      uploadPendingInlineImage(annotationUploadContext(), key, signal),
    [annotationUploadContext],
  )

  /** 标注完成：上传新图并替换该节点的图片 */
  const replaceInlineImage = useCallback(
    async (key: string, file: File, signal?: AbortSignal): Promise<boolean> => {
      const wasPending = pendingFilesRef.current.has(key)
      replacingKeysRef.current.add(key)
      try {
        return await replaceInlineImageWithAnnotated(annotationUploadContext(), {
          key,
          file,
          wasPending,
          signal,
        })
      } finally {
        replacingKeysRef.current.delete(key)
      }
    },
    [annotationUploadContext],
  )

  /** 按 key 删除节点（取消本次新建的图 / 详情层移除） */
  const removeAttachment = useCallback(
    (key: string) => {
      if (pendingFilesRef.current.delete(key)) {
        setPendingRenderCount(pendingFilesRef.current.size)
      }
      if (hasInlineEntry(inlineGroupKey, key)) {
        // 登记表里的项：中止上传、释放 File、删节点一起收拾
        removeInlineEntry(inlineGroupKey, key)
        return
      }
      getEditor()?.removeAttachment?.(key)
    },
    [getEditor, inlineGroupKey],
  )

  // 内联状态下，节点视图通过这个稳定 ref 回调到上传状态机
  inlineActionsRef.current = {
    onPreview: (item: InlineAttachmentPreviewItem, anchor) => {
      // 标注页开着的时候不接图片点击：已经有未保存的笔画，绝不能一键切到另一张图把它换掉
      if (annotating) {
        // 拦下来是对的，但要能查到「用户点了、被守卫挡了」，不是没反应
        console.info('[图片标注] 标注中忽略图片点击', { key: item.key })
        return
      }
      if (item.type === 'image' && item.key && onInlineImageAnnotate) {
        onInlineImageAnnotate({ key: item.key, src: item.url ?? item.src, name: item.name })
        return
      }
      if (item.type === 'image') {
        onAttachmentPreview?.({
          kind: 'image',
          url: item.url ?? item.src,
          attachmentSrc: item.src,
          filename: item.name,
          alt: item.name,
        })
        return
      }
      openFileRef({
        attachmentSrc: item.src,
        linkText: item.name,
        onPreviewRequest: onAttachmentPreview,
        anchor,
      })
    },
    onOpenDetail: (key: string) => {
      const attrs = editorRef.current?.getAttachment(key)
      setDetailTarget({ key, name: attrs?.name ?? '' })
    },
    onRemoved: (key: string) => {
      // 退格 / 清空：中止在途请求、释放 File
      if (pendingFilesRef.current.delete(key)) {
        setPendingRenderCount(pendingFilesRef.current.size)
      }
      dropInlineEntry(inlineGroupKey, key)
      onInlineImageRemoved?.(key)
    },
    onAnchored: (key: string, anchor: number) => {
      // 每次文档事务后回写位置：卸载后回来按它插回原位置
      setInlineAnchor(inlineGroupKey, key, anchor)
    },
    // 替换期间也算「在途」：否则对账插件会把正在替换的节点当成对不上上传表，标成失败
    isLiveUpload: (key: string) =>
      hasInlineEntry(inlineGroupKey, key) ||
      replacingKeysRef.current.has(key) ||
      pendingFilesRef.current.has(key),
    ...(longTextPaste ? { onLongTextPaste: handleLongTextPaste } : {}),
  }

  return {
    inlineGroupKey,
    inlineSnapshot,
    inlinePreparing,
    pendingRenderCount,
    detailTarget,
    setDetailTarget,
    inlineActionsRef,
    uploadInline,
    insertImageAndUpload,
    insertPendingImage,
    insertReadyImage,
    ensureReadyImage,
    uploadPendingImage,
    replaceInlineImage,
    removeAttachment,
  }
}

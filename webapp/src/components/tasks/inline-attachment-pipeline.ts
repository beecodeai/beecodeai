/**
 * 内联附件的流水线：单文件大小分流、进入上传队列。
 *
 * 顺序不能反——对账插件在插入那次事务里就会检查「uploading 但登记表没有 → 标失败」：
 * 先分类、再登记、再插占位、最后按并发 2 压缩并开始上传。
 */
import type { MentionEditorRef } from '@/components/mention-editor.js'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentTooLargeMessage,
} from '@/lib/sdk/modules/attachment.js'
import { isAnnotatableImage } from './annotatable-image.js'
import { MAX_IMAGE_PREVIEW_BYTES, readImagePreview } from './attachment-utils.js'
import {
  compressImageForUpload,
  isCompressibleImage,
  shouldCompressImage,
} from './image-compress.js'
import type { InlineUploadEntry } from './inline-attachment-upload-store.js'
import {
  registerInlineUpload,
  setInlineFile,
  setInlinePreview,
  startInlineUpload,
} from './inline-attachment-upload-store.js'

const ATTACHMENT_LIMIT_MIB = ATTACHMENT_UPLOAD_MAX_BYTES / (1024 * 1024)

/**
 * 按单文件上限分流。
 *
 * 超限的图如果会压缩，先放行；压完仍超限时由上传错误兜底。
 */
export function splitInlineAcceptable(
  files: File[],
  original: boolean,
): { accepted: File[]; oversized: File[] } {
  const accepted: File[] = []
  const oversized: File[] = []
  for (const file of files) {
    if (file.size <= ATTACHMENT_UPLOAD_MAX_BYTES) {
      accepted.push(file)
      continue
    }
    if (!original && isCompressibleImage(file)) {
      accepted.push(file)
      continue
    }
    oversized.push(file)
  }
  return { accepted, oversized }
}

/** 超限提示：单个带文件名，多个给数量。 */
export function attachmentLimitError(files: File[]): string {
  if (files.length === 1) return `${files[0].name}: ${attachmentTooLargeMessage()}`
  return `${files.length} 个文件超过 ${ATTACHMENT_LIMIT_MIB} MiB 上限`
}

/** 节点 attrs 只带展示所需字段；src 由登记表 / 后续 updateAttachment 写入。 */
export function toPlaceholder(entry: InlineUploadEntry) {
  return {
    key: entry.key,
    name: entry.name,
    type: entry.type,
    preview: entry.preview,
    status: entry.status,
  }
}

export interface IngestInlineFilesOptions {
  /** 已通过大小检查、准备进内联队列的文件 */
  files: File[]
  /** 原图上传：不压缩 */
  original: boolean
  /** 展示名（长文本粘贴的标题）；只作用于第一个文件 */
  displayName?: string
  /** 内联附件的分组键 */
  groupKey: string
  /** 取当前编辑器（卸载后为空，后续步骤全部跳过写节点） */
  getEditor: () => MentionEditorRef | null
  /** 插完占位是否把焦点交还编辑器 */
  focusAfterInsert: boolean
}

/** 返回是否发生过压缩失败（调用方据此提示「部分图片压缩失败，已上传原图」）。 */
export async function ingestInlineFiles({
  files,
  original,
  displayName,
  groupKey,
  getEditor,
  focusAfterInsert,
}: IngestInlineFilesOptions): Promise<{
  compressionFailed: boolean
  entries: InlineUploadEntry[]
}> {
  const editor = getEditor()
  if (!editor) return { compressionFailed: false, entries: [] }

  // 只有能解码的图片才进图片节点；HEIC/TIFF/PSD 等走文件节点，避免点进白屏标注。
  const classified = await Promise.all(
    files.map(async (file) => ({
      file,
      type: (await isAnnotatableImage(file)) ? ('image' as const) : ('file' as const),
    })),
  )
  const entries = classified.map(({ file, type }, index) =>
    registerInlineUpload(groupKey, {
      // 长文本粘贴只有一个文件：节点展示标题，服务端文件名仍是清洗后的标题 + .md
      name: index === 0 && displayName ? displayName : file.name,
      ...(index === 0 && displayName ? { displayName } : {}),
      type,
      file,
    }),
  )

  // 评论：不抢焦点（从工具栏选文件时键盘本来收着，插入不该弹）；
  // 创建层 focusAfterInsert：插完回编辑器，接着写。
  editor.insertAttachmentPlaceholders(entries.map(toPlaceholder), { focus: focusAfterInsert })

  // 小图先挂本地缩略图，不等上传完成
  for (const entry of entries) {
    const file = entry.file
    if (entry.type !== 'image' || !file) continue
    if (file.size > MAX_IMAGE_PREVIEW_BYTES) continue
    void readImagePreview(file).then((preview) => {
      if (!preview) return
      setInlinePreview(groupKey, entry.key, preview)
      getEditor()?.updateAttachment(entry.key, { preview })
    })
  }

  // 压缩和上传流水线：每张压完就交给登记表（登记表限并发 2），避免多张 4K 同时解码。
  let compressionFailed = false
  const queue = [...entries]
  const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
    for (;;) {
      const entry = queue.shift()
      if (!entry) break
      const file = entry.file
      if (entry.type === 'image' && file && !original && shouldCompressImage(file)) {
        const result = await compressImageForUpload(file)
        if (result.failed) compressionFailed = true
        if (result.file !== file) {
          // 压缩可能把 PNG 改成 JPG：名字和大小先跟着换，上传完成再用 Server 文件名校准。
          setInlineFile(groupKey, entry.key, result.file)
          getEditor()?.updateAttachment(entry.key, { name: result.file.name })
        }
      }
      startInlineUpload(groupKey, entry.key)
    }
  })
  await Promise.all(workers)
  return { compressionFailed, entries }
}

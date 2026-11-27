/**
 * 打开一个附件引用：可预览的进预览层，下载类走操作面板。
 *
 * 评论里的文件链接和输入区里的内联文件条共用这一份判定——同一类文件在两处
 * 点开的行为必须一致，不能各写一套 fileActionKind 分流。
 */
import {
  fileActionSheetActions,
  useActionSheetStore,
} from '@/components/attachment-preview/action-sheet-store'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { fileActionKind } from '@/utils/file-action'
import { extractStoredFilename, withExtensionFallback } from '@/utils/file-resource-url'

export interface OpenFileRefParams {
  /** mention://attachment/<id>.<ext> */
  attachmentSrc: string
  /** Markdown 里的链接文字，用来推导展示文件名 */
  linkText: string
  onPreviewRequest?: AttachmentPreviewRequestHandler
  /** 会话详情页那种「只按文件处理」的宿主：不预览、不进专用查看器 */
  preferDownload?: boolean
  /** 触发元素：桌面操作面板贴着它展开；程序化调用没有触发元素时留空。 */
  anchor?: HTMLElement | null
}

export function openFileRef({
  attachmentSrc,
  linkText,
  onPreviewRequest,
  preferDownload = false,
  anchor = null,
}: OpenFileRefParams): void {
  const filename = withExtensionFallback(linkText, attachmentSrc)
  const typeFilename = extractStoredFilename(attachmentSrc)
  const kind = preferDownload ? 'download' : fileActionKind(typeFilename)

  if (kind !== 'preview' || !onPreviewRequest) {
    useActionSheetStore.getState().request(
      {
        kind: 'file',
        attachmentSrc,
        filename,
        typeFilename,
        actions: fileActionSheetActions(kind === 'preview' ? { preview: true } : {}),
      },
      anchor,
    )
    return
  }

  onPreviewRequest({ kind: 'text', attachmentSrc, filename, typeFilename })
}

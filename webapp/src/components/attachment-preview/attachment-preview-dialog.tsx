import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewRequestHandler, AttachmentPreviewTarget } from './types'
import { usePreviewHistory } from './use-preview-history'

interface AttachmentPreviewDialogProps {
  target: AttachmentPreviewTarget | null
  onClose: () => void
  nested?: boolean
  /** 预览内容里再点开附件时的下一层入口（不传时预览内容里的附件走下载 / 复制面板）。 */
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

export function AttachmentPreviewDialog({
  target,
  onClose,
  nested,
  onPreviewRequest,
}: AttachmentPreviewDialogProps) {
  const closePreview = usePreviewHistory(target === null ? 0 : 1, onClose)
  const title =
    target?.kind === 'text'
      ? target.filename
      : target?.kind === 'mermaid' || target?.kind === 'svg'
        ? target.title
        : target?.kind === 'url'
          ? (target.label ?? target.url)
          : (target?.filename ?? target?.alt ?? '图片预览')

  return (
    <FullscreenSheet
      open={target !== null}
      onClose={closePreview}
      title={title}
      header={null}
      variant="viewer"
      bodyClassName="overflow-hidden"
    >
      {target && (
        <AttachmentPreviewContent
          target={target}
          onClose={closePreview}
          contentWidth="document"
          nested={nested}
          onPreviewRequest={onPreviewRequest}
        />
      )}
    </FullscreenSheet>
  )
}

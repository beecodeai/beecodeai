import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'
import { usePreviewHistory } from './use-preview-history'

interface AttachmentPreviewDialogProps {
  target: AttachmentPreviewTarget | null
  onClose: () => void
  nested?: boolean
}

export function AttachmentPreviewDialog({ target, onClose, nested }: AttachmentPreviewDialogProps) {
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
      contentWidth="full"
      bodyClassName="overflow-hidden"
    >
      {target && (
        <AttachmentPreviewContent target={target} onClose={closePreview} nested={nested} />
      )}
    </FullscreenSheet>
  )
}

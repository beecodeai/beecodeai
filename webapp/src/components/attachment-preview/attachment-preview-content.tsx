import { ImagePreviewContent } from './image-preview-content'
import { TextAttachmentPreviewContent } from './text-attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'

interface AttachmentPreviewContentProps {
  target: AttachmentPreviewTarget
  onClose: () => void
  onFallback: () => void
}

export function AttachmentPreviewContent({
  target,
  onClose,
  onFallback,
}: AttachmentPreviewContentProps) {
  if (target.kind === 'image') {
    return <ImagePreviewContent url={target.url} alt={target.alt} onClose={onClose} />
  }
  return (
    <TextAttachmentPreviewContent
      key={target.url}
      target={target}
      onClose={onClose}
      onFallback={onFallback}
    />
  )
}

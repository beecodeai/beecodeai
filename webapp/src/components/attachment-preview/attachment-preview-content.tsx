import { ImagePreviewContent } from './image-preview-content'
import { TextAttachmentPreviewContent } from './text-attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'

interface AttachmentPreviewContentProps {
  target: AttachmentPreviewTarget
  onClose: () => void
}

export function AttachmentPreviewContent({ target, onClose }: AttachmentPreviewContentProps) {
  if (target.kind === 'image') {
    return (
      <ImagePreviewContent
        key={target.url}
        url={target.url}
        attachmentSrc={target.attachmentSrc}
        filename={target.filename}
        alt={target.alt}
        onClose={onClose}
      />
    )
  }
  return (
    <TextAttachmentPreviewContent key={target.attachmentSrc} target={target} onClose={onClose} />
  )
}

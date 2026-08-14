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
        url={target.url}
        taskId={target.taskId}
        attachmentSrc={target.attachmentSrc}
        alt={target.alt}
        onClose={onClose}
      />
    )
  }
  return (
    <TextAttachmentPreviewContent key={target.attachmentSrc} target={target} onClose={onClose} />
  )
}

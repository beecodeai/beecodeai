import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'

interface TaskAttachmentPreviewProps {
  target: AttachmentPreviewTarget
  onClose: () => void
  imageNavigation?: {
    index: number
    count: number
    onPrevious: () => void
    onNext: () => void
  }
}

export function TaskAttachmentPreview({
  target,
  onClose,
  imageNavigation,
}: TaskAttachmentPreviewProps) {
  return (
    <section
      className="absolute inset-0 z-10 min-h-0 overflow-hidden bg-background"
      aria-label="附件预览"
    >
      <AttachmentPreviewContent
        target={target}
        onClose={onClose}
        imageNavigation={imageNavigation}
      />
    </section>
  )
}

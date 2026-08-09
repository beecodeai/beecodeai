import { openAttachment } from '@/utils/open-link'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'

interface TaskAttachmentPreviewProps {
  target: AttachmentPreviewTarget
  onClose: () => void
}

export function TaskAttachmentPreview({ target, onClose }: TaskAttachmentPreviewProps) {
  return (
    <section
      className="absolute inset-0 z-10 min-h-0 overflow-hidden bg-background"
      aria-label="附件预览"
    >
      <AttachmentPreviewContent
        target={target}
        onClose={onClose}
        onFallback={() => {
          onClose()
          if (target.kind === 'text') void openAttachment(target.url)
        }}
      />
    </section>
  )
}

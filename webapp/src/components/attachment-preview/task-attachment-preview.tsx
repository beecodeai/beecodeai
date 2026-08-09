import { openAttachment } from '@/utils/open-link'
import { ImagePreviewContent } from './image-preview-content'
import { TextAttachmentPreviewContent } from './text-attachment-preview-content'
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
      {target.kind === 'image' ? (
        <ImagePreviewContent url={target.url} alt={target.alt} onClose={onClose} />
      ) : (
        <TextAttachmentPreviewContent
          target={target}
          onClose={onClose}
          onFallback={() => {
            onClose()
            void openAttachment(target.url)
          }}
        />
      )}
    </section>
  )
}

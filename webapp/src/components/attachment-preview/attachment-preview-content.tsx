import { ImagePreviewContent } from './image-preview-content'
import { TextAttachmentPreviewContent } from './text-attachment-preview-content'
import type { AttachmentPreviewTarget } from './types'

interface AttachmentPreviewContentProps {
  target: AttachmentPreviewTarget
  onClose: () => void
  imageNavigation?: {
    index: number
    count: number
    onPrevious: () => void
    onNext: () => void
  }
}

export function AttachmentPreviewContent({
  target,
  onClose,
  imageNavigation,
}: AttachmentPreviewContentProps) {
  if (target.kind === 'image') {
    return (
      <ImagePreviewContent
        key={target.galleryKey ?? target.url}
        url={target.url}
        attachmentSrc={target.attachmentSrc}
        filename={target.filename}
        alt={target.alt}
        fileAccessPaths={target.fileAccessPaths}
        onClose={onClose}
        navigation={imageNavigation}
      />
    )
  }
  return (
    <TextAttachmentPreviewContent key={target.attachmentSrc} target={target} onClose={onClose} />
  )
}

import type { MentionInfo } from '@/components/markdown/markdown-content'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { AttachmentPreviewContent } from './attachment-preview-content'
import type { AttachmentPreviewRequestHandler, AttachmentPreviewTarget } from './types'

interface TaskAttachmentPreviewProps {
  target: AttachmentPreviewTarget
  onClose: () => void
  nested?: boolean
  active?: boolean
  layerIndex?: number
  onPreviewRequest?: AttachmentPreviewRequestHandler
  onMentionClick?: (mention: MentionInfo) => void
  onPullRequestClick?: (link: PullRequestLink) => void
  imageNavigation?: {
    index: number
    count: number
    onPrevious: () => void
    onNext: () => void
  }
  /** 任务页传入时，App 托管图片可进标注 */
  onAnnotateImage?: (item: { src: string; name: string; ref?: string }) => void
}

export function TaskAttachmentPreview({
  target,
  onClose,
  nested,
  active = true,
  layerIndex = 0,
  onPreviewRequest,
  onMentionClick,
  onPullRequestClick,
  imageNavigation,
  onAnnotateImage,
}: TaskAttachmentPreviewProps) {
  return (
    <section
      className="absolute inset-0 z-10 min-h-0 overflow-hidden bg-background"
      aria-label="附件预览"
      aria-hidden={!active || undefined}
      inert={!active || undefined}
      style={{ zIndex: 10 + layerIndex }}
    >
      <AttachmentPreviewContent
        target={target}
        onClose={onClose}
        contentWidth="full"
        nested={nested}
        onPreviewRequest={onPreviewRequest}
        onMentionClick={onMentionClick}
        onPullRequestClick={onPullRequestClick}
        imageNavigation={imageNavigation}
        onAnnotateImage={onAnnotateImage}
      />
    </section>
  )
}

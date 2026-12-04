import type { MentionInfo } from '@/components/markdown/markdown-content'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { ImagePreviewContent } from './image-preview-content'
import { MermaidPreviewContent } from './mermaid-preview-content'
import { TextAttachmentPreviewContent } from './text-attachment-preview-content'
import type { AttachmentPreviewRequestHandler, AttachmentPreviewTarget } from './types'
import { UrlPreviewContent } from './url-preview-content'

interface AttachmentPreviewContentProps {
  target: AttachmentPreviewTarget
  onClose: () => void
  nested?: boolean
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

export function AttachmentPreviewContent({
  target,
  onClose,
  nested,
  onPreviewRequest,
  onMentionClick,
  onPullRequestClick,
  imageNavigation,
  onAnnotateImage,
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
        nested={nested}
        navigation={imageNavigation}
        onAnnotateImage={onAnnotateImage}
      />
    )
  }
  if (target.kind === 'mermaid' || target.kind === 'svg') {
    return (
      <MermaidPreviewContent
        svgContent={target.svgContent}
        title={target.title}
        onClose={onClose}
        nested={nested}
      />
    )
  }
  if (target.kind === 'url') {
    return <UrlPreviewContent target={target} onClose={onClose} nested={nested} />
  }
  return (
    <TextAttachmentPreviewContent
      key={target.attachmentSrc}
      target={target}
      onClose={onClose}
      nested={nested}
      onPreviewRequest={onPreviewRequest}
      onMentionClick={onMentionClick}
      onPullRequestClick={onPullRequestClick}
    />
  )
}

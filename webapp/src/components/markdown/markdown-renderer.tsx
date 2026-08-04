/** Stateful Markdown host used by task comments, task descriptions and chat. */

import { memo, useCallback, useMemo, useState } from 'react'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import {
  type PullRequestProjectionState,
  projectPullRequestLinks,
} from '@/services/pull-request-projection'
import { openAttachment, openLink } from '@/utils/open-link'
import { AttachmentViewer } from '../chat/attachment-viewer'
import { ImagePreviewModal } from '../chat/image-preview-modal'
import { type MarkdownAttachmentInfo, MarkdownContent, type MentionInfo } from './markdown-content'

export type { MentionInfo } from './markdown-content'

interface MarkdownRendererProps {
  content: string
  className?: string
  isStreaming?: boolean
  enableMermaid?: boolean
  enableImagePreview?: boolean
  onMentionClick?: (mention: MentionInfo) => void
  pullRequestLinks?: PullRequestLink[]
  pullRequestStates?: PullRequestProjectionState
  onPullRequestClick?: (link: PullRequestLink) => void
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className,
  isStreaming = false,
  enableMermaid = true,
  enableImagePreview = false,
  onMentionClick,
  pullRequestLinks,
  pullRequestStates,
  onPullRequestClick,
}: MarkdownRendererProps) {
  const [previewImage, setPreviewImage] = useState<string | null>(null)
  const [attachmentView, setAttachmentView] = useState<MarkdownAttachmentInfo | null>(null)
  const handleClosePreview = useCallback(() => setPreviewImage(null), [])
  const handleCloseAttachmentView = useCallback(() => setAttachmentView(null), [])
  const projectedPullRequestLinks = useMemo(
    () =>
      pullRequestStates
        ? projectPullRequestLinks(pullRequestLinks, pullRequestStates)
        : pullRequestLinks,
    [pullRequestLinks, pullRequestStates],
  )

  return (
    <>
      <MarkdownContent
        content={content}
        className={className}
        isStreaming={isStreaming}
        enableMermaid={enableMermaid}
        enableImagePreview={enableImagePreview}
        onMentionClick={onMentionClick}
        onImagePreview={setPreviewImage}
        onTextAttachmentClick={setAttachmentView}
        onAttachmentClick={openAttachment}
        onLinkClick={openLink}
        pullRequestLinks={projectedPullRequestLinks}
        onPullRequestClick={onPullRequestClick}
      />

      {enableImagePreview && <ImagePreviewModal url={previewImage} onClose={handleClosePreview} />}

      {attachmentView && (
        <AttachmentViewer
          url={attachmentView.url}
          filename={attachmentView.filename}
          typeFilename={attachmentView.typeFilename}
          attachmentSrc={attachmentView.attachmentSrc}
          onClose={handleCloseAttachmentView}
        />
      )}
    </>
  )
})

/** Stateful Markdown host used by task comments, task descriptions and chat. */

import { memo, useCallback, useMemo, useState } from 'react'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type {
  AttachmentPreviewRequestHandler,
  AttachmentPreviewTarget,
} from '@/components/attachment-preview/types'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import {
  type PullRequestProjectionState,
  projectPullRequestLinks,
} from '@/services/pull-request-projection'
import { openAttachment, openLink } from '@/utils/open-link'
import { MarkdownContent, type MentionInfo } from './markdown-content'

export type { MentionInfo } from './markdown-content'

interface MarkdownRendererProps {
  content: string
  className?: string
  isStreaming?: boolean
  enableMermaid?: boolean
  enableImagePreview?: boolean
  onMentionClick?: (mention: MentionInfo) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  pullRequestLinks?: PullRequestLink[]
  pullRequestStates?: PullRequestProjectionState
  onPullRequestClick?: (link: PullRequestLink) => void
  fileAccessPaths?: Record<string, string>
  imagePreviewKeyPrefix?: string
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className,
  isStreaming = false,
  enableMermaid = true,
  enableImagePreview = false,
  onMentionClick,
  onPreviewRequest,
  pullRequestLinks,
  pullRequestStates,
  onPullRequestClick,
  fileAccessPaths,
  imagePreviewKeyPrefix,
}: MarkdownRendererProps) {
  const [localPreview, setLocalPreview] = useState<AttachmentPreviewTarget | null>(null)
  const handleClosePreview = useCallback(() => setLocalPreview(null), [])
  const handlePreviewRequest = useCallback(
    (target: AttachmentPreviewTarget) => {
      if (onPreviewRequest) {
        onPreviewRequest(target)
        return
      }
      setLocalPreview(target)
    },
    [onPreviewRequest],
  )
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
        onPreviewRequest={handlePreviewRequest}
        onAttachmentClick={openAttachment}
        onLinkClick={openLink}
        pullRequestLinks={projectedPullRequestLinks}
        onPullRequestClick={onPullRequestClick}
        fileAccessPaths={fileAccessPaths}
        imagePreviewKeyPrefix={imagePreviewKeyPrefix}
      />

      {!onPreviewRequest && (
        <AttachmentPreviewDialog target={localPreview} onClose={handleClosePreview} />
      )}
    </>
  )
})

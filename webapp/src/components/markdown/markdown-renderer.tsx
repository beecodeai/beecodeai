/** Stateful Markdown host used by task comments, task descriptions, chat and skill docs. */

import { memo, useMemo } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import {
  type PullRequestProjectionState,
  projectPullRequestLinks,
} from '@/services/pull-request-projection'
import { MarkdownContent, type MentionInfo } from './markdown-content'

export type { MentionInfo } from './markdown-content'

interface MarkdownRendererProps {
  content: string
  className?: string
  variant?: 'compact' | 'document'
  enableMermaid?: boolean
  enableImagePreview?: boolean
  onMentionClick?: (mention: MentionInfo) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  pullRequestLinks?: PullRequestLink[]
  pullRequestStates?: PullRequestProjectionState
  onPullRequestClick?: (link: PullRequestLink) => void
  fileAccessPaths?: Record<string, string>
  imagePreviewKeyPrefix?: string
  /** 轻量只读：链接只弹复制 Sheet，mermaid/svg 按普通代码块；图片默认不可点，显式传 enableImagePreview + onPreviewRequest 时可预览。 */
  readonly?: boolean
  /**
   * 文件链接动作。'preview'（默认，任务详情）可 App 内预览；'download'（会话详情）
   * 只处理图片和文本，其余一律按文件下载 / 打开，不加播放器或专用查看器。
   */
  fileAttachmentMode?: 'preview' | 'download'
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className,
  variant,
  enableMermaid = true,
  enableImagePreview = false,
  onMentionClick,
  onPreviewRequest,
  pullRequestLinks,
  pullRequestStates,
  onPullRequestClick,
  fileAccessPaths,
  imagePreviewKeyPrefix,
  readonly = false,
  fileAttachmentMode = 'preview',
}: MarkdownRendererProps) {
  const projectedPullRequestLinks = useMemo(
    () =>
      pullRequestStates
        ? projectPullRequestLinks(pullRequestLinks, pullRequestStates)
        : pullRequestLinks,
    [pullRequestLinks, pullRequestStates],
  )

  return (
    <MarkdownContent
      content={content}
      className={className}
      variant={variant}
      enableMermaid={readonly ? false : enableMermaid}
      enableSvg={!readonly}
      // 图片预览不随 readonly 关闭：默认参数不变，只有显式传参的调用方才可点（任务详情只读卡片）。
      enableImagePreview={enableImagePreview}
      onMentionClick={readonly ? undefined : onMentionClick}
      onPreviewRequest={onPreviewRequest}
      pullRequestLinks={readonly ? undefined : projectedPullRequestLinks}
      onPullRequestClick={readonly ? undefined : onPullRequestClick}
      fileAccessPaths={fileAccessPaths}
      imagePreviewKeyPrefix={imagePreviewKeyPrefix}
      readonly={readonly}
      fileAttachmentMode={fileAttachmentMode}
    />
  )
})

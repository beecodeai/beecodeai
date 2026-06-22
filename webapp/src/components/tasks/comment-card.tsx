/**
 * CommentCard — Comment 卡片
 *
 * Boss 消息：蓝色气泡（右侧）
 * Agent 消息：白色气泡（左侧）
 *
 * 乐观更新状态（仅 human 消息）：
 * - pending：时间行左侧显示 loading spinner
 * - failed：时间行左侧显示红色圆圈感叹号，点击重试
 */

import { CircleAlert, Loader2 } from 'lucide-react'
import { memo } from 'react'
import { MarkdownRenderer, type MentionInfo } from '@/components/markdown/markdown-renderer.js'
import type { CommentEvent } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/utils/time-format.js'

interface CommentCardProps {
  comment: CommentEvent
  agentDisplayName?: string
  onMentionClick?: (mention: MentionInfo) => void
  onRetry?: (comment: CommentEvent) => void
}

export const CommentCard = memo(function CommentCard({
  comment,
  agentDisplayName,
  onMentionClick,
  onRetry,
}: CommentCardProps) {
  const isHuman = comment.author_type === 'human'
  const authorName = isHuman ? 'Boss' : (agentDisplayName ?? comment.author_id ?? 'Agent')
  const isPending = comment.optimisticStatus === 'pending'
  const isFailed = comment.optimisticStatus === 'failed'

  return (
    <div className={cn('flex flex-col w-full min-w-0', isHuman ? 'items-end' : 'items-start')}>
      {/* 发送者名称 + 时间 + 状态图标 */}
      <div className={cn('flex items-center gap-2 mb-1', isHuman && 'flex-row-reverse')}>
        <span className="text-[16px] font-medium text-slate-600">{authorName}</span>
        <span className="text-[12px] text-slate-400">{formatDateTime(comment.created_at)}</span>
        {/* 发送状态图标（仅 human 评论，放在时间左边） */}
        {isHuman && isPending && (
          <Loader2 size={16} className="animate-spin text-slate-400 shrink-0" />
        )}
        {isHuman && isFailed && (
          <button
            type="button"
            onClick={() => onRetry?.(comment)}
            className="shrink-0 rounded-full hover:opacity-70 active:scale-90 transition-all"
            title="发送失败，点击重试"
          >
            <CircleAlert size={16} className="text-red-500" />
          </button>
        )}
      </div>

      {/* 消息气泡 */}
      <div className="w-full min-w-0">
        <div
          className={cn(
            'w-full rounded-2xl px-4 py-2.5 break-words overflow-hidden min-w-0',
            isHuman
              ? 'bg-primary/10 text-foreground rounded-tr-md'
              : 'bg-white text-foreground rounded-tl-md',
          )}
        >
          <MarkdownRenderer
            content={comment.content}
            className="text-[16px] leading-relaxed"
            enableImagePreview={true}
            resolveAttachmentUrls={true}
            onMentionClick={onMentionClick}
          />
        </div>
      </div>
    </div>
  )
})

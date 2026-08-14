/**
 * CommentCard — Comment 卡片
 *
 * Boss 消息：蓝色气泡（右侧）
 * Agent 消息：白色气泡（左侧）
 *
 * Agent 长评论（超过 160vh 阈值）支持折叠/展开：
 * - 折叠态：max-h-[160vh] + overflow-hidden + 渐变遮罩 + "展开全文" 按钮
 * - 展开态：去掉 max-height，内容自然展开，页面滚动查看完整内容 + "收起" 按钮
 * - 折叠状态由父组件管理，页面级保持
 *
 * 乐观更新状态（仅 human 消息）：
 * - pending：时间行左侧显示 loading spinner
 * - failed：时间行左侧显示红色圆圈感叹号，点击重试
 */

import { Check, ChevronDown, ChevronUp, CircleAlert, Copy, Loader2 } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { MarkdownRenderer, type MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { useClipboard } from '@/hooks/use-clipboard'
import type { CommentEvent, PullRequestLink } from '@/lib/schemas/task-events.js'
import { cn } from '@/lib/utils'
import type { PullRequestProjectionState } from '@/services/pull-request-projection.js'
import { openLink } from '@/utils/open-link'
import { formatDateTime } from '@/utils/time-format.js'

/** Agent 长评论折叠态最大高度（160vh） */
const LONG_COMMENT_MAX_HEIGHT = '160vh'

interface CommentCardProps {
  comment: CommentEvent
  agentDisplayName?: string
  onMentionClick?: (mention: MentionInfo) => void
  onRetry?: (comment: CommentEvent) => void
  /** 是否展开（仅 Agent 长评论有意义） */
  expanded?: boolean
  /** 切换展开/折叠 */
  onToggleExpand?: () => void
  /** 当前查看的任务 ID，用于判断是否显示跨任务标签 */
  currentTaskId?: string
  onPullRequestClick?: (link: PullRequestLink) => void
  pullRequestStates?: PullRequestProjectionState
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

export const CommentCard = memo(function CommentCard({
  comment,
  agentDisplayName,
  onMentionClick,
  onRetry,
  expanded = true,
  onToggleExpand,
  currentTaskId,
  onPullRequestClick,
  pullRequestStates,
  onPreviewRequest,
}: CommentCardProps) {
  const navigate = useNavigate()
  const isHuman = comment.authorType === 'human'
  const isAgent = comment.authorType === 'agent'
  const isSystem = comment.authorType === 'system'
  const authorName = isHuman
    ? 'Boss'
    : isSystem
      ? '系统'
      : (agentDisplayName ?? comment.authorId ?? 'Agent')
  const isPending = comment.optimisticStatus === 'pending'
  const isFailed = comment.optimisticStatus === 'failed'
  const mergeSuccessNotice = isSystem ? parseMergeSuccessNotice(comment.content) : null

  // 跨任务标签：仅 agent 评论且 authorTaskId 不同于当前任务时才显示
  const showCrossTaskTag =
    isAgent && comment.authorTaskId && currentTaskId && comment.authorTaskId !== currentTaskId

  // 测量内容实际高度，判断是否需要折叠
  // 使用 scrollHeight 而非 contentRect.height，避免 max-height 导致的循环：
  // contentRect.height 受 max-height 约束 → 折叠后变小 → isLong 翻转 → 去掉折叠 → 又变大 → 循环
  const contentRef = useRef<HTMLDivElement>(null)
  const [isLong, setIsLong] = useState(false)

  // useLayoutEffect: 在浏览器 paint 前同步测量，避免首次渲染闪烁长内容再折叠
  useLayoutEffect(() => {
    const el = contentRef.current
    if (!el || !isAgent) return

    // 首次同步测量
    const threshold = window.innerHeight * 1.6
    if (el.scrollHeight > threshold) {
      setIsLong(true)
    }

    // ResizeObserver 持续监听内容高度变化（如图片加载、窗口旋转）
    // threshold 在回调内动态计算，适配窗口尺寸变化
    const observer = new ResizeObserver(() => {
      setIsLong(el.scrollHeight > window.innerHeight * 1.6)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [isAgent])

  const isCollapsed = isLong && !expanded

  const handleExpandToggle = useCallback(() => {
    onToggleExpand?.()
  }, [onToggleExpand])

  // 复制评论 Markdown 内容
  const { copy, copied } = useClipboard()
  const handleCopy = useCallback(() => {
    copy(comment.content)
  }, [comment.content, copy])

  return (
    <div className={cn('flex flex-col w-full min-w-0', isHuman ? 'items-end' : 'items-start')}>
      {/* 发送者名称 + 时间 + 状态图标 */}
      <div className={cn('flex items-center gap-2 mb-1', isHuman && 'flex-row-reverse')}>
        <span className="text-[16px] font-medium text-slate-600">{authorName}</span>
        {showCrossTaskTag && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              navigate(`/tasks/${comment.authorTaskId}`)
            }}
            className="text-[12px] text-blue-500 hover:text-blue-600 active:text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded-full font-medium cursor-pointer transition-colors"
          >
            via #{comment.authorTaskId}
          </button>
        )}
        <span className="text-[12px] text-slate-400">{formatDateTime(comment.createdAt)}</span>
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
            'w-full rounded-2xl break-words overflow-hidden min-w-0',
            isHuman
              ? 'bg-primary/10 text-foreground rounded-tr-md px-4 py-2.5'
              : isSystem
                ? 'bg-slate-50 text-foreground border border-slate-200 px-4 py-2.5'
                : 'bg-white text-foreground rounded-tl-md',
          )}
        >
          {/* 内容区域：Agent 长评论折叠时限制高度，展开后全高度页面滚动 */}
          <div
            ref={isAgent ? contentRef : undefined}
            className={cn('relative', isAgent && 'px-4 py-2.5', isCollapsed && 'overflow-hidden')}
            style={isCollapsed ? { maxHeight: LONG_COMMENT_MAX_HEIGHT } : undefined}
          >
            {mergeSuccessNotice ? (
              <MergeSuccessNotice notice={mergeSuccessNotice} />
            ) : (
              <MarkdownRenderer
                content={comment.content}
                taskId={currentTaskId}
                className="text-[16px] leading-relaxed"
                enableImagePreview={true}
                onMentionClick={onMentionClick}
                onPreviewRequest={onPreviewRequest}
                pullRequestLinks={comment.pullRequestLinks}
                pullRequestStates={pullRequestStates}
                onPullRequestClick={onPullRequestClick}
              />
            )}

            {/* 渐变遮罩（仅 Agent 长评论折叠态） */}
            {isCollapsed && (
              <div className="absolute bottom-0 left-0 right-0 h-20 bg-gradient-to-t from-white to-transparent pointer-events-none" />
            )}
          </div>

          {/* 展开/收起按钮（仅 Agent 长评论） */}
          {isLong && isAgent && (
            <button
              type="button"
              onClick={handleExpandToggle}
              className="w-full flex items-center justify-center gap-1 px-4 py-2 text-[13px] text-blue-500 hover:text-blue-600 active:text-blue-700 transition-colors border-t border-slate-100"
            >
              {expanded ? (
                <>
                  <ChevronUp size={14} />
                  <span>收起</span>
                </>
              ) : (
                <>
                  <ChevronDown size={14} />
                  <span>展开全文</span>
                </>
              )}
            </button>
          )}
        </div>

        {/* 复制按钮 — 始终显示（手机无 hover） */}
        <button
          type="button"
          onClick={handleCopy}
          className={cn(
            'mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[12px] text-slate-400 hover:text-slate-600 hover:bg-slate-100 active:scale-95 transition-all',
            isHuman && 'self-end',
          )}
          title="复制评论"
        >
          {copied ? <Check size={12} className="text-green-500" /> : <Copy size={12} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
    </div>
  )
})

interface MergeSuccessNoticeData {
  url: string
  platform: string
  attemptedAt: string
  cliResult: string
  refreshState: string
  diagnostic: string | null
}

function parseMergeSuccessNotice(content: string): MergeSuccessNoticeData | null {
  if (!content.startsWith('### PR/MR 合并成功\n')) return null
  const fields = new Map<string, string>()
  for (const line of content.split('\n')) {
    const match = /^- ([^:：]+)[：:](.*)$/.exec(line)
    if (match) fields.set(match[1].trim(), match[2].trim())
  }
  const url = fields.get('URL')
  const platform = fields.get('平台')
  const attemptedAt = fields.get('操作时间')
  const cliResult = fields.get('CLI 结果')
  const refreshState = fields.get('刷新状态')
  if (!url || !platform || !attemptedAt || !cliResult || !refreshState) return null
  return {
    url,
    platform,
    attemptedAt,
    cliResult,
    refreshState,
    diagnostic: fields.get('诊断') ?? null,
  }
}

function MergeSuccessNotice({ notice }: { notice: MergeSuccessNoticeData }) {
  const [showDiagnostic, setShowDiagnostic] = useState(false)
  const platform =
    notice.platform === 'github'
      ? 'GitHub'
      : notice.platform === 'gitlab'
        ? 'GitLab'
        : notice.platform === 'gitee'
          ? 'Gitee'
          : notice.platform
  let identity = notice.url
  try {
    const parsed = new URL(notice.url)
    const number = parsed.pathname.split('/').filter(Boolean).at(-1)
    identity = `${notice.platform === 'gitlab' ? '!' : '#'}${number ?? ''}`
  } catch {
    // Keep the canonical URL visible if an old stored notice is malformed.
  }
  return (
    <div className="min-w-0 space-y-2 text-sm">
      <div className="flex items-center gap-2 font-medium text-emerald-700 dark:text-emerald-400">
        <Check size={16} className="shrink-0" />
        <span>{platform} 平台已确认合并</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-slate-600">
        <a
          href={notice.url}
          className="font-medium text-primary underline"
          onClick={(event) => {
            event.preventDefault()
            void openLink(notice.url)
          }}
        >
          {identity}
        </a>
        <span>{new Date(notice.attemptedAt).toLocaleString()}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-slate-600">
        <span>{`CLI ${notice.cliResult}`}</span>
        <span>{`平台状态 ${notice.refreshState}`}</span>
      </div>
      {notice.diagnostic && (
        <div>
          <button
            type="button"
            className="text-xs text-slate-500 underline"
            onClick={() => setShowDiagnostic((value) => !value)}
          >
            {showDiagnostic ? '收起技术诊断' : '查看技术诊断'}
          </button>
          {showDiagnostic && (
            <p className="mt-1 break-words rounded bg-slate-100 p-2 font-mono text-xs text-slate-700">
              {notice.diagnostic}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

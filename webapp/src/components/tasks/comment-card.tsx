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
 * 乐观更新状态（仅 user 消息）：
 * - pending：时间行左侧显示 loading spinner
 * - failed：时间行左侧显示红色圆圈感叹号，点击重试
 */

import { Check, ChevronDown, ChevronUp, CircleAlert, Copy, Loader2, Puzzle } from 'lucide-react'
import { memo, type ReactNode, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { MarkdownRenderer, type MentionInfo } from '@/components/markdown/markdown-renderer.js'
import type { ReactionAlign } from '@/components/tasks/reaction-chips'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatTaskReference, formatTaskReferenceFor } from '@/lib/display-labels'
import type {
  AppliedTaskAgentChange,
  CommentEvent,
  PullRequestLink,
} from '@/lib/schemas/task-events.js'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store.js'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { formatDateTime } from '@/utils/time-format.js'

/** Agent 长评论折叠态最大高度（160vh） */
const LONG_COMMENT_MAX_HEIGHT = '160vh'

function describeAgentChange(
  change: AppliedTaskAgentChange | TaskAgentChange,
  getAgentName: (id: number | null) => string,
): string {
  if (change.action === 'assign_role') {
    const role = change.role === 'executor' ? '执行者' : '审查者'
    return `${role} → ${getAgentName(change.toAgentId)}`
  }
  const name = getAgentName(change.agentId)
  if (change.action === 'assign_agent') return `分配了智能体：${name}`
  if (change.action === 'pause_agent') return `${name} 已停用`
  if (change.action === 'resume_agent') return `${name} 恢复`
  return `移除了智能体：${name}`
}

interface CommentCardProps {
  comment: CommentEvent
  agentName?: string
  onMentionClick?: (mention: MentionInfo) => void
  onRetry?: (comment: CommentEvent) => void
  /** 是否展开（仅 Agent 长评论有意义） */
  expanded?: boolean
  /** 切换展开/折叠 */
  onToggleExpand?: () => void
  /** 当前查看的任务 ID，用于判断是否显示跨任务标签 */
  currentTaskId?: number
  onPullRequestClick?: (link: PullRequestLink) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  imagePreviewKeyPrefix?: string
  /** 轻回复 chip，渲染在气泡与复制按钮之间；按消息侧对齐 */
  reactions?: (align: ReactionAlign) => ReactNode
  /** 定位后短暂高亮：已审评论换边框颜色，未审评论用 1.5px inset 黄边。 */
  highlighted?: boolean
  /** 这条是从两行过程记录展开的：展开就是全文，不套 160vh；气泡内无条件有「收起」。 */
  processExpanded?: boolean
  /** 收起回两行过程记录。 */
  onCollapseProcess?: () => void
}

export const CommentCard = memo(function CommentCard({
  comment,
  agentName,
  onMentionClick,
  onRetry,
  expanded = true,
  onToggleExpand,
  currentTaskId,
  onPullRequestClick,
  onPreviewRequest,
  imagePreviewKeyPrefix,
  reactions,
  highlighted = false,
  processExpanded = false,
  onCollapseProcess,
}: CommentCardProps) {
  const navigate = useNavigate()
  const currentUserId = useOptionalAppRuntime()?.user?.id
  const agents = useAgentStore((state) => state.agents)
  const tasks = useTaskStore((state) => state.taskById)
  const pullRequestStates = useTaskStore((state) => state.pullRequestStates)
  const repos = useRepoStore((state) => state.repos)
  const isUser = comment.authorType === 'user'
  const isAgent = comment.authorType === 'agent'
  const isSystem = comment.authorType === 'system'
  const isProgram = comment.authorType === 'programToken'
  // 用户消息统一右对齐；Agent/系统消息左对齐。
  const alignEnd = isUser
  // 只有 Agent 消息折叠；用户/系统消息全展开。
  const isCollapsible = isAgent || isProgram
  const authorName = isUser
    ? comment.authorId === currentUserId
      ? '我'
      : (comment.authorDisplayName ?? '未知用户')
    : isSystem
      ? '系统'
      : isProgram
        ? (comment.authorDisplayName ?? '未知程序')
        : (agentName ?? comment.authorId ?? '智能体')
  // 程序令牌详情只对 owner 可读；其他人渲染纯文本，避免死链。
  const canOpenProgram =
    isProgram &&
    comment.authorId !== null &&
    comment.programTokenOwnerUserId !== undefined &&
    comment.programTokenOwnerUserId === currentUserId
  const isPending = comment.optimisticStatus === 'pending'
  const isFailed = comment.optimisticStatus === 'failed'
  const displayedChanges = comment.pendingAgentChanges ?? comment.agentChanges ?? []
  const changesPending = comment.pendingAgentChanges !== undefined
  const getAgentName = (id: number | null) => {
    if (id === null) return '未分配'
    return agents.find((agent) => agent.id === id)?.name ?? `智能体 ${id}`
  }
  const agentChangesText = displayedChanges
    .map((change) => describeAgentChange(change, getAgentName))
    .join('；')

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
    if (!el || !isCollapsible) return

    // 首次同步测量
    const threshold = () => window.innerHeight * 1.6
    if (el.scrollHeight > threshold()) {
      setIsLong(true)
    }

    // ResizeObserver 持续监听内容高度变化（如图片加载、窗口旋转）
    const observer = new ResizeObserver(() => {
      setIsLong(el.scrollHeight > threshold())
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [isCollapsible])

  // 过程项展开就是全文，不再套 160vh；完整项仍是 160vh ↔ 全文。
  const isCollapsed = isLong && !expanded && !processExpanded

  const handleExpandToggle = useCallback(() => {
    onToggleExpand?.()
  }, [onToggleExpand])

  // 复制评论 Markdown 内容
  const { copy, copied } = useClipboard()
  const handleCopy = useCallback(() => {
    copy(comment.content)
  }, [comment.content, copy])

  return (
    <div className="w-full min-w-0">
      {agentChangesText && (
        <div className="flex items-center justify-center gap-2 py-2">
          <span className="text-[14px] text-slate-400 break-words">{agentChangesText}</span>
          <span className="text-[12px] text-slate-300 shrink-0">
            {formatDateTime(comment.createdAt)}
          </span>
          {!comment.content && changesPending && isPending && (
            <Loader2 size={14} className="animate-spin text-slate-400 shrink-0" />
          )}
          {!comment.content && isFailed && (
            <button
              type="button"
              onClick={() => onRetry?.(comment)}
              className="shrink-0 rounded-full hover:opacity-70 active:scale-90 transition-all"
              title="发送失败，点击重试"
            >
              <CircleAlert size={14} className="text-red-500" />
            </button>
          )}
        </div>
      )}

      {comment.content && (
        <div className={cn('flex flex-col w-full min-w-0', alignEnd ? 'items-end' : 'items-start')}>
          {/* 发送者名称 + 时间 + 状态图标 */}
          <div className={cn('flex items-center gap-2 mb-1', alignEnd && 'flex-row-reverse')}>
            {isProgram ? (
              <>
                {canOpenProgram ? (
                  <button
                    type="button"
                    className="text-[16px] font-medium leading-none text-slate-600 transition-colors hover:text-primary"
                    onClick={() => navigate(`/program-tokens/${comment.authorId}`)}
                  >
                    {authorName}
                  </button>
                ) : (
                  <span className="text-[16px] font-medium leading-none text-slate-600">
                    {authorName}
                  </span>
                )}
                {/* 图标用自己的 12px 盒，跟随行 flex 居中；不要继承名称的 16px 行高盒。 */}
                <span className="flex h-3 w-3 shrink-0 -translate-y-[1.5px] items-center justify-center">
                  <Puzzle size={11} className="text-muted-foreground" aria-label="程序" />
                </span>
              </>
            ) : (
              <span className="text-[16px] font-medium text-slate-600">{authorName}</span>
            )}
            {showCrossTaskTag && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  navigate(`/home/tasks/${comment.authorTaskId}`)
                }}
                className="text-[12px] text-blue-500 hover:text-blue-600 active:text-blue-700 bg-blue-50 px-1.5 py-0.5 rounded-full font-medium cursor-pointer transition-colors"
              >
                via {(() => {
                  const sourceTask = tasks[comment.authorTaskId!]
                  if (!sourceTask) return formatTaskReference(comment.authorTaskId!, null)
                  const repoName =
                    sourceTask.repoId === null
                      ? null
                      : repos.find((repo) => repo.id === sourceTask.repoId)?.name
                  return formatTaskReferenceFor(sourceTask, repoName)
                })()}
              </button>
            )}
            <span className="-translate-y-[1px] text-[12px] leading-none text-slate-400">
              {formatDateTime(comment.createdAt)}
            </span>
            {/* 发送状态图标（仅 user 评论，放在时间左边） */}
            {isUser && isPending && (
              <Loader2 size={16} className="animate-spin text-slate-400 shrink-0" />
            )}
            {isUser && isFailed && (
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
                'transition-[border-color,box-shadow] duration-500',
                alignEnd
                  ? 'bg-primary/10 text-foreground rounded-tr-md px-4 py-2.5'
                  : isSystem
                    ? 'bg-slate-50 text-foreground border border-slate-200 px-4 py-2.5'
                    : 'bg-white text-foreground rounded-tl-md',
                // 已审（展示层从 accept reaction 派生）的 Agent 评论加 1.5px 边框；一旦已审永久保留。
                // 定位高亮：已审评论保持 1.5px 宽度、只换颜色（不产生 1.5px 位移）；
                // 未审评论用 inset ring，透明黄边常驻，淡出时只过渡颜色。
                !alignEnd && comment.reviewed
                  ? highlighted
                    ? 'border-[1.5px] border-amber-400/60'
                    : 'border-[1.5px] border-primary/40'
                  : highlighted
                    ? 'shadow-[inset_0_0_0_1.5px_rgba(251,191,36,0.6)]'
                    : 'shadow-[inset_0_0_0_1.5px_rgba(251,191,36,0)]',
              )}
            >
              {/* 内容区域：Agent 长评论折叠时限制高度，展开后全高度页面滚动 */}
              <div
                ref={isCollapsible ? contentRef : undefined}
                className={cn(
                  'relative',
                  isCollapsible && 'px-4 py-2.5',
                  isCollapsed && 'overflow-hidden',
                )}
                style={isCollapsed ? { maxHeight: LONG_COMMENT_MAX_HEIGHT } : undefined}
              >
                <MarkdownRenderer
                  content={comment.content}
                  className="text-[16px] leading-relaxed"
                  enableImagePreview={true}
                  onMentionClick={onMentionClick}
                  onPreviewRequest={onPreviewRequest}
                  pullRequestLinks={comment.pullRequestLinks}
                  pullRequestStates={pullRequestStates}
                  onPullRequestClick={onPullRequestClick}
                  fileAccessPaths={comment.fileAccessPaths}
                  imagePreviewKeyPrefix={imagePreviewKeyPrefix}
                />

                {/* 渐变遮罩（Agent 长评论折叠态） */}
                {isCollapsed && (
                  <div className="absolute bottom-0 left-0 right-0 h-20 bg-gradient-to-t from-white to-transparent pointer-events-none" />
                )}
              </div>

              {/* 展开/收起：完整项沿用 160vh 的「展开全文 / 收起」；
                  过程项展开就是全文，只有「收起」回两行；系统消息也一样。 */}
              {(processExpanded || isLong) && (
                <div className="flex w-full items-center justify-center gap-1 border-t border-slate-100 px-4 py-2">
                  {processExpanded ? (
                    <button
                      type="button"
                      onClick={onCollapseProcess}
                      className="flex items-center gap-1 text-[13px] text-blue-500 transition-colors hover:text-blue-600 active:text-blue-700"
                    >
                      <ChevronUp size={14} />
                      <span>收起</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleExpandToggle}
                      className="flex items-center gap-1 text-[13px] text-blue-500 transition-colors hover:text-blue-600 active:text-blue-700"
                    >
                      {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      <span>{expanded ? '收起' : '展开全文'}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* 轻回复 chip — 紧贴气泡下方，按气泡侧对齐 */}
            {reactions && (
              <div className="mt-1 w-full min-w-0">{reactions(alignEnd ? 'end' : 'start')}</div>
            )}

            {/* 复制按钮 — 始终显示（手机无 hover），随消息侧对齐 */}
            <div className={cn('mt-1.5 flex w-full min-w-0', alignEnd && 'justify-end')}>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[12px] text-slate-400 hover:text-slate-600 hover:bg-slate-100 active:scale-95 transition-all"
                title="复制评论"
              >
                {copied ? <Check size={12} className="text-green-500" /> : <Copy size={12} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

/**
 * SystemEventCard — 系统事件卡片
 *
 * 渲染非 comment 的 Task 事件。
 * 紧凑、居中、灰色样式，区别于 CommentCard 的卡片式布局。
 *
 * 对于有 content 的事件，使用 CommentCard 展示内容。
 * 注意：task_created 由对话页按评论卡渲染（正文是任务行当前描述的读时投影）；
 * 这里只处理其他系统事件。
 */

import { memo, type ReactNode } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { CommentCard } from '@/components/tasks/comment-card.js'
import type { ReactionAlign } from '@/components/tasks/reaction-chips'
import { formatTaskReference, formatTaskReferenceFor } from '@/lib/display-labels'
import type {
  AppliedTaskAgentChange,
  CommentEvent,
  PullRequestLink,
  TaskEvent,
} from '@/lib/schemas/task-events.js'
import {
  WORKFLOW_STAGE_LABELS,
  type WorkflowAction,
  workflowActionLabel,
} from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { hasTaskEventContent } from '@/utils/task-event-content.js'
import { formatDateTime } from '@/utils/time-format.js'

interface SystemEventCardProps {
  event: TaskEvent
  getAgentName: (agentId: number) => string
  /** 从 stage ID 获取显示名称（由父组件注入，避免组件内 getState） */
  getStageName?: (id: string) => string
  /** 当前查看的任务 ID，传递给 CommentCard 用于跨任务标签 */
  currentTaskId?: number
  onMentionClick?: (mention: MentionInfo) => void
  onPullRequestClick?: (link: PullRequestLink) => void
  onRetry?: (comment: CommentEvent, workflowAction?: WorkflowAction) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  imagePreviewKeyPrefix?: string
  /** 轻回复 chip，有内容时交给内部 CommentCard 渲染在气泡与复制之间；按消息侧对齐 */
  reactions?: (align: ReactionAlign) => ReactNode
  /** 定位后短暂高亮：给事件文本加 1.5px 黄边。 */
  highlighted?: boolean
  /** 这条是从两行过程记录展开的：展开就是全文，气泡内无条件有「收起」。 */
  processExpanded?: boolean
  /** 收起回两行过程记录。 */
  onCollapseProcess?: () => void
}

/**
 * 将事件转换为人类可读的中文文本
 */
function formatEventText(
  event: TaskEvent,
  getAgentName: (id: number) => string,
  _getStageName: (id: string) => string,
  getTaskReference: (id: number) => string,
): string | null {
  switch (event.type) {
    case 'workflow_action': {
      const action = event.workflowAction
      // 旧模型事件读取时动作置空：有正文按汇报卡、无正文折叠（不渲染）。
      if (!action) return null
      // 提交中还没有真实的阶段迁移：只显示动作名，避免出现「讨论 → 讨论」这种假迁移。
      if (event.optimisticStatus === 'pending')
        return `${workflowActionLabel(action, event.oldStage)}…`
      if (action === 'enter-privileged' || action === 'exit-privileged')
        return workflowActionLabel(action)
      const oldLabel = event.oldStage ? WORKFLOW_STAGE_LABELS[event.oldStage] : '?'
      const newLabel = event.newStage ? WORKFLOW_STAGE_LABELS[event.newStage] : '?'
      return `${workflowActionLabel(action, event.oldStage)}：${oldLabel} → ${newLabel}`
    }
    case 'agents_updated':
      return event.content ?? formatAgentChanges(event.changes, getAgentName)
    case 'task_closed':
      return '关闭了任务'
    case 'task_reopened':
      return '重新打开了任务'
    case 'tasks_linked':
      return `关联了任务 ${getTaskReference(event.relatedTaskId)}`
    case 'task_triggered':
      return '触发了任务'
    case 'pull_request_merged':
      return '变更已合并'
    case 'task_created':
    case 'comment':
    case 'auto_follow_up':
    case 'child_event':
    case 'reaction':
      return null
    default:
      return assertNever(event)
  }
}

function formatAgentChanges(
  changes: AppliedTaskAgentChange[],
  getAgentName: (id: number) => string,
): string {
  const parts: string[] = []
  for (const change of changes) {
    if (change.action === 'assign_agent')
      parts.push(`分配了智能体：${getAgentName(change.agentId)}`)
    if (change.action === 'pause_agent') parts.push(`${getAgentName(change.agentId)} 已停用`)
    if (change.action === 'resume_agent') parts.push(`${getAgentName(change.agentId)} 恢复`)
    if (change.action === 'remove_agent')
      parts.push(`移除了智能体：${getAgentName(change.agentId)}`)
    if (change.action === 'assign_role') {
      const target = change.toAgentId === null ? '未设置' : getAgentName(change.toAgentId)
      parts.push(`${change.role === 'executor' ? '执行者' : '审查者'} → ${target}`)
    }
  }
  return parts.join('；')
}

function assertNever(event: never): never {
  throw new Error(`Unsupported task event: ${JSON.stringify(event)}`)
}

export const SystemEventCard = memo(function SystemEventCard({
  event,
  getAgentName,
  getStageName: getStageNameProp,
  currentTaskId,
  onMentionClick,
  onPullRequestClick,
  onRetry,
  onPreviewRequest,
  imagePreviewKeyPrefix,
  reactions,
  highlighted = false,
  processExpanded = false,
  onCollapseProcess,
}: SystemEventCardProps) {
  const defaultGetStageName = (id: string) => id
  const getStageName = getStageNameProp ?? defaultGetStageName
  const tasks = useTaskStore((state) => state.taskById)
  const repos = useRepoStore((state) => state.repos)
  const getTaskReference = (taskId: number) => {
    const task = tasks[taskId]
    if (!task) return formatTaskReference(taskId, null)
    const repoName =
      task.repoId === null ? null : repos.find((repo) => repo.id === task.repoId)?.name
    return formatTaskReferenceFor(task, repoName)
  }

  // agents_updated 的 content 是整句系统说明，只作一行系统文本，不再渲染成评论气泡。
  const content =
    event.type !== 'agents_updated' && hasTaskEventContent(event) ? event.content : null
  // 变更合并的正文已经以「变更已合并：」开头，再叠一行居中标签就是重复。
  const text =
    event.type === 'pull_request_merged' && content
      ? null
      : formatEventText(event, getAgentName, getStageName, getTaskReference)

  // 构造 CommentEvent 对象用于 CommentCard 展示。
  // task_triggered 的 content 是触发时带给 Agent 的系统提示：作者按 system 展示，
  // 避免手动触发时显示成“我”或某个 Agent；成员变更仍复用 agentChanges 的展示。
  const contentAsComment: CommentEvent | null =
    content ||
    (event.type === 'workflow_action' &&
      ((event.agentChanges?.length ?? 0) > 0 || (event.pendingAgentChanges?.length ?? 0) > 0)) ||
    (event.type === 'task_triggered' && (event.agentChanges?.length ?? 0) > 0)
      ? {
          id: event.id,
          taskId: event.taskId,
          type: 'comment',
          authorId: event.type === 'task_triggered' ? null : event.authorId,
          authorType: event.type === 'task_triggered' ? 'system' : event.authorType,
          authorTaskId:
            event.type === 'task_triggered'
              ? null
              : (event as { authorTaskId?: number | null }).authorTaskId,
          createdAt: event.createdAt,
          content: content ?? '',
          fileAccessPaths: event.fileAccessPaths,
          agentChanges:
            event.type === 'workflow_action' || event.type === 'task_triggered'
              ? event.agentChanges
              : undefined,
          pendingAgentChanges:
            event.type === 'workflow_action' ? event.pendingAgentChanges : undefined,
          pullRequestLinks: 'pullRequestLinks' in event ? event.pullRequestLinks : undefined,
          optimisticStatus: event.type === 'workflow_action' ? event.optimisticStatus : undefined,
          optimisticKey: event.type === 'workflow_action' ? event.optimisticKey : undefined,
        }
      : null

  // comment / auto_follow_up / child_event 由对话页按评论卡渲染，这里不重复；
  // 其余事件没有文本也没有正文时不渲染。
  const renderedByCommentCard =
    event.type === 'comment' || event.type === 'auto_follow_up' || event.type === 'child_event'
  if (!text && (renderedByCommentCard || !contentAsComment)) return null

  return (
    <div className="flex flex-col items-center gap-1 py-2">
      {text && (
        <div className="relative flex items-center justify-center gap-2">
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute -inset-2 rounded-xl border-[1.5px] transition-[border-color] duration-500',
              highlighted ? 'border-amber-400/60' : 'border-transparent',
            )}
          />
          <span className="relative text-[14px] text-slate-400 break-words">{text}</span>
          <span className="relative text-[12px] text-slate-300 shrink-0">
            {formatDateTime(event.createdAt)}
          </span>
        </div>
      )}
      {contentAsComment && (
        <div className="w-full mt-1">
          <CommentCard
            comment={contentAsComment}
            agentName={event.authorId === null ? undefined : getAgentName(event.authorId)}
            currentTaskId={currentTaskId}
            onMentionClick={onMentionClick}
            onPullRequestClick={onPullRequestClick}
            onPreviewRequest={onPreviewRequest}
            imagePreviewKeyPrefix={imagePreviewKeyPrefix}
            reactions={reactions}
            processExpanded={processExpanded}
            onCollapseProcess={onCollapseProcess}
            onRetry={(comment) =>
              onRetry?.(
                comment,
                event.type === 'workflow_action' ? event.workflowAction : undefined,
              )
            }
          />
        </div>
      )}
      {!contentAsComment && reactions && (
        <div className="mt-1 w-full min-w-0">{reactions('center')}</div>
      )}
    </div>
  )
})

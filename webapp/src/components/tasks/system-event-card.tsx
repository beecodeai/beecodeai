/**
 * SystemEventCard — 系统事件卡片
 *
 * 渲染非 comment 的 Task 事件。
 * 紧凑、居中、灰色样式，区别于 CommentCard 的卡片式布局。
 *
 * 对于有 content 的事件，使用 CommentCard 展示内容。
 * 注意：task_created 事件不在详情页展示（描述从 TaskConfig.description 直接渲染）。
 */

import { memo, type ReactNode } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { CommentCard } from '@/components/tasks/comment-card.js'
import type { ReactionAlign } from '@/components/tasks/reaction-chips'
import { formatTaskReference } from '@/lib/display-labels'
import type { CommentEvent, PullRequestLink, TaskEvent } from '@/lib/schemas/task-events.js'
import {
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_STAGE_LABELS,
  type WorkflowAction,
} from '@/lib/task-workflow.js'
import type { PullRequestProjectionState } from '@/services/pull-request-projection.js'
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
  pullRequestStates?: PullRequestProjectionState
  onRetry?: (comment: CommentEvent, workflowAction?: WorkflowAction) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
  imagePreviewKeyPrefix?: string
  /** 轻回复 chip，有内容时交给内部 CommentCard 渲染在气泡与复制之间；按消息侧对齐 */
  reactions?: (align: ReactionAlign) => ReactNode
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
    case 'workflow_action':
      if (
        event.workflowAction === 'enter-privileged' ||
        event.workflowAction === 'exit-privileged'
      ) {
        return WORKFLOW_ACTION_LABELS[event.workflowAction]
      }
      return `${WORKFLOW_ACTION_LABELS[event.workflowAction]}：${WORKFLOW_STAGE_LABELS[event.oldStage]} → ${WORKFLOW_STAGE_LABELS[event.newStage]}`
    case 'agents_updated': {
      const parts: string[] = []
      for (const change of event.changes) {
        if (change.action === 'assign_agent')
          parts.push(`分配了 Agent: ${getAgentName(change.agentId)}`)
        if (change.action === 'pause_agent') parts.push(`${getAgentName(change.agentId)} 已停用`)
        if (change.action === 'resume_agent') parts.push(`${getAgentName(change.agentId)} 恢复`)
        if (change.action === 'remove_agent')
          parts.push(`移除了 Agent: ${getAgentName(change.agentId)}`)
        if (change.action === 'assign_role') {
          const target = change.toAgentId === null ? '未设置' : getAgentName(change.toAgentId)
          parts.push(`${change.role === 'executor' ? '执行者' : '审查者'} → ${target}`)
        }
      }
      return parts.join('；')
    }
    case 'task_closed':
      return '关闭了任务'
    case 'task_reopened':
      return '重新打开了任务'
    case 'tasks_linked':
      return `关联了 Task ${getTaskReference(event.relatedTaskId)}`
    case 'task_triggered':
      return '触发了任务'
    case 'pull_request_merged':
      return 'PR/MR 合并成功'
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
  pullRequestStates,
  onRetry,
  onPreviewRequest,
  imagePreviewKeyPrefix,
  reactions,
}: SystemEventCardProps) {
  const defaultGetStageName = (id: string) => id
  const getStageName = getStageNameProp ?? defaultGetStageName
  const tasks = useTaskStore((state) => state.taskById)
  const repos = useRepoStore((state) => state.repos)
  const historicalRepos = useRepoStore((state) => state.historicalRepos)
  const getTaskReference = (taskId: number) => {
    const task = tasks[taskId]
    return formatTaskReference(
      taskId,
      task
        ? (repos.find((repo) => repo.id === task.repoId) ?? historicalRepos[task.repoId])?.name
        : null,
    )
  }

  const text = formatEventText(event, getAgentName, getStageName, getTaskReference)
  if (!text) return null

  const content = hasTaskEventContent(event) ? event.content : null

  // 构造 CommentEvent 对象用于 CommentCard 展示
  const contentAsComment: CommentEvent | null =
    content ||
    (event.type === 'workflow_action' &&
      ((event.agentChanges?.length ?? 0) > 0 || (event.pendingAgentChanges?.length ?? 0) > 0))
      ? {
          id: event.id,
          taskId: event.taskId,
          type: 'comment',
          authorId: event.authorId,
          authorType: event.authorType,
          authorTaskId: (event as { authorTaskId?: number | null }).authorTaskId,
          createdAt: event.createdAt,
          content: content ?? '',
          fileAccessPaths: event.fileAccessPaths,
          agentChanges: event.type === 'workflow_action' ? event.agentChanges : undefined,
          pendingAgentChanges:
            event.type === 'workflow_action' ? event.pendingAgentChanges : undefined,
          pullRequestLinks: 'pullRequestLinks' in event ? event.pullRequestLinks : undefined,
          optimisticStatus: event.type === 'workflow_action' ? event.optimisticStatus : undefined,
          optimisticKey: event.type === 'workflow_action' ? event.optimisticKey : undefined,
        }
      : null

  return (
    <div className="flex flex-col items-center gap-1 py-2">
      <div className="flex items-center justify-center gap-2">
        <span className="text-[14px] text-slate-400 break-words">{text}</span>
        <span className="text-[12px] text-slate-300 shrink-0">
          {formatDateTime(event.createdAt)}
        </span>
      </div>
      {contentAsComment && (
        <div className="w-full mt-1">
          <CommentCard
            comment={contentAsComment}
            agentName={event.authorId === null ? undefined : getAgentName(event.authorId)}
            currentTaskId={currentTaskId}
            onMentionClick={onMentionClick}
            onPullRequestClick={onPullRequestClick}
            pullRequestStates={pullRequestStates}
            onPreviewRequest={onPreviewRequest}
            imagePreviewKeyPrefix={imagePreviewKeyPrefix}
            reactions={reactions}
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
        <div className="mt-1 w-full min-w-0">
          {reactions(event.authorType === 'human' ? 'end' : 'start')}
        </div>
      )}
    </div>
  )
})

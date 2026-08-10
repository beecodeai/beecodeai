/**
 * SystemEventCard — 系统事件卡片
 *
 * 渲染非 comment 的 Task 事件（stage_changed, agents_updated 等）。
 * 紧凑、居中、灰色样式，区别于 CommentCard 的卡片式布局。
 *
 * 对于有 content 的事件（stage_changed），使用 CommentCard 展示内容。
 * 注意：task_created 事件不在详情页展示（描述从 TaskConfig.description 直接渲染）。
 */

import { memo } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { MentionInfo } from '@/components/markdown/markdown-renderer.js'
import { CommentCard } from '@/components/tasks/comment-card.js'
import type { CommentEvent, PullRequestLink, TaskEvent } from '@/lib/schemas/task-events.js'
import {
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_STAGE_LABELS,
  type WorkflowAction,
} from '@/lib/task-workflow.js'
import type { PullRequestProjectionState } from '@/services/pull-request-projection.js'
import { hasTaskEventContent } from '@/utils/task-event-content.js'
import { formatDateTime } from '@/utils/time-format.js'

interface SystemEventCardProps {
  event: TaskEvent
  getAgentName: (agentId: string) => string
  /** 从 stage ID 获取显示名称（由父组件注入，避免组件内 getState） */
  getStageName?: (id: string) => string
  /** 当前查看的任务 ID，传递给 CommentCard 用于跨任务标签 */
  currentTaskId?: string
  onMentionClick?: (mention: MentionInfo) => void
  onPullRequestClick?: (link: PullRequestLink) => void
  pullRequestStates?: PullRequestProjectionState
  onRetry?: (comment: CommentEvent, workflowAction?: WorkflowAction) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

/**
 * 将事件转换为人类可读的中文文本
 */
function formatEventText(
  event: TaskEvent,
  getAgentName: (id: string) => string,
  getStageName: (id: string) => string,
): string | null {
  switch (event.type) {
    case 'stage_changed': {
      const oldStage = event.old_stage ? getStageName(event.old_stage) : '未设置'
      const newStage = event.new_stage ? getStageName(event.new_stage) : '未设置'
      let text = `阶段从「${oldStage}」变为「${newStage}」`
      if (event.add_agents && event.add_agents.length > 0) {
        text += `，分配了 ${event.add_agents.map(getAgentName).join(', ')}`
      }
      return text
    }
    case 'workflow_action':
      if (
        event.workflow_action === 'enter-privileged' ||
        event.workflow_action === 'exit-privileged'
      ) {
        return WORKFLOW_ACTION_LABELS[event.workflow_action]
      }
      return `${WORKFLOW_ACTION_LABELS[event.workflow_action]}：${WORKFLOW_STAGE_LABELS[event.old_stage]} → ${WORKFLOW_STAGE_LABELS[event.new_stage]}`
    case 'agents_updated': {
      const parts: string[] = []
      if ('changes' in event) {
        for (const change of event.changes) {
          if (change.action === 'assign_agent')
            parts.push(`分配了 Agent: ${getAgentName(change.agent_id)}`)
          if (change.action === 'pause_agent') parts.push(`${getAgentName(change.agent_id)} 待命`)
          if (change.action === 'resume_agent') parts.push(`${getAgentName(change.agent_id)} 恢复`)
          if (change.action === 'remove_agent')
            parts.push(`移除了 Agent: ${getAgentName(change.agent_id)}`)
          if (change.action === 'assign_role') {
            const target = change.to_agent_id === null ? '未设置' : getAgentName(change.to_agent_id)
            parts.push(`${change.role === 'executor' ? '执行者' : '审查者'} → ${target}`)
          }
        }
        return parts.join('；')
      }
      const added = event.added ?? []
      const paused = event.paused ?? []
      const removed = event.removed ?? []
      if (added.length > 0) {
        parts.push(`分配了 Agent: ${added.map(getAgentName).join(', ')}`)
      }
      if (paused.length > 0) {
        parts.push(`${paused.map(getAgentName).join(', ')} 待命`)
      }
      if (removed.length > 0) {
        parts.push(`移除了 Agent: ${removed.map(getAgentName).join(', ')}`)
      }
      return parts.join('；')
    }
    case 'task_closed':
      return '关闭了任务'
    case 'task_reopened':
      return '重新打开了任务'
    case 'tasks_linked':
      return `关联了 Task #${event.related_task_id}`
    case 'task_triggered':
      return '触发了任务'
    case 'task_created':
    case 'comment':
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
}: SystemEventCardProps) {
  const defaultGetStageName = (id: string) => id
  const getStageName = getStageNameProp ?? defaultGetStageName

  const text = formatEventText(event, getAgentName, getStageName)
  if (!text) return null

  const content = hasTaskEventContent(event) ? event.content : null

  // 构造 CommentEvent 对象用于 CommentCard 展示
  const contentAsComment: CommentEvent | null = content
    ? {
        id: event.id,
        task_id: event.task_id,
        type: 'comment',
        author_id: event.author_id,
        author_type: event.author_type,
        author_task_id: (event as { author_task_id?: string | null }).author_task_id,
        created_at: event.created_at,
        content,
        pull_request_links: 'pull_request_links' in event ? event.pull_request_links : undefined,
        optimisticStatus: event.type === 'workflow_action' ? event.optimisticStatus : undefined,
        optimisticKey: event.type === 'workflow_action' ? event.optimisticKey : undefined,
      }
    : null

  return (
    <div className="flex flex-col items-center gap-1 py-2">
      <div className="flex items-center justify-center gap-2">
        <span className="text-[14px] text-slate-400 break-words">{text}</span>
        <span className="text-[12px] text-slate-300 shrink-0">
          {formatDateTime(event.created_at)}
        </span>
      </div>
      {contentAsComment && (
        <div className="w-full mt-1">
          <CommentCard
            comment={contentAsComment}
            currentTaskId={currentTaskId}
            onMentionClick={onMentionClick}
            onPullRequestClick={onPullRequestClick}
            pullRequestStates={pullRequestStates}
            onPreviewRequest={onPreviewRequest}
            onRetry={(comment) =>
              onRetry?.(
                comment,
                event.type === 'workflow_action' ? event.workflow_action : undefined,
              )
            }
          />
        </div>
      )}
    </div>
  )
})

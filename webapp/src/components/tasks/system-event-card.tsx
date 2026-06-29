/**
 * SystemEventCard — 系统事件卡片
 *
 * 渲染非 comment 的 Task 事件（title_changed, stage_changed, agents_updated 等）。
 * 紧凑、居中、灰色样式，区别于 CommentCard 的卡片式布局。
 *
 * 对于有 content 的事件（task_created、stage_changed），使用 CommentCard 展示内容。
 */

import { memo, useMemo } from 'react'
import { CommentCard } from '@/components/tasks/comment-card.js'
import type { CommentEvent, TaskEvent } from '@/lib/schemas/task-events.js'
import { useStageStore } from '@/services/stage-store.js'
import { formatDateTime } from '@/utils/time-format.js'

interface SystemEventCardProps {
  event: TaskEvent
  getAgentName: (agentId: string) => string
  /** 从 stage ID 获取显示名称（由父组件注入，避免组件内 getState） */
  getStageName?: (id: string) => string
}

/**
 * 将事件转换为人类可读的中文文本
 */
function formatEventText(
  event: TaskEvent,
  getAgentName: (id: string) => string,
  getStageName: (id: string) => string,
): string {
  switch (event.type) {
    case 'title_changed':
      return `标题从「${event.old_title}」改为「${event.new_title}」`
    case 'stage_changed': {
      const oldStage = event.old_stage ? getStageName(event.old_stage) : '未设置'
      const newStage = event.new_stage ? getStageName(event.new_stage) : '未设置'
      let text = `阶段从「${oldStage}」变为「${newStage}」`
      if (event.add_agents && event.add_agents.length > 0) {
        text += `，分配了 ${event.add_agents.map(getAgentName).join(', ')}`
      }
      return text
    }
    case 'agents_updated': {
      const parts: string[] = []
      if (event.add.length > 0) {
        parts.push(`分配了 Agent: ${event.add.map(getAgentName).join(', ')}`)
      }
      if (event.remove.length > 0) {
        parts.push(`取消分配 Agent: ${event.remove.map(getAgentName).join(', ')}`)
      }
      return parts.join('；')
    }
    case 'agents_paused': {
      const parts: string[] = []
      if (event.add.length > 0) {
        parts.push(`${event.add.map(getAgentName).join(', ')} 待命`)
      }
      if (event.remove.length > 0) {
        parts.push(`${event.remove.map(getAgentName).join(', ')} 恢复`)
      }
      return parts.join('；')
    }
    case 'task_closed':
      return '关闭了任务'
    case 'task_reopened':
      return '重新打开了任务'
    case 'tasks_linked':
      return `关联了 Task #${event.related_task_id}`
    case 'task_created': {
      // 兼容 daemon 的 new_title 和 webapp 的 title 字段
      const title = 'new_title' in event ? event.new_title : event.title
      return `创建了任务: ${title}`
    }
    default:
      return ''
  }
}

export const SystemEventCard = memo(function SystemEventCard({
  event,
  getAgentName,
  getStageName: getStageNameProp,
}: SystemEventCardProps) {
  // 订阅 stages 变化，构建 stage 名称解析器
  const stages = useStageStore((s) => s.stages)
  const defaultGetStageName = useMemo(() => {
    const stageMap = new Map(stages.map((s) => [s.id, s]))
    return (id: string) => stageMap.get(id)?.id ?? id
  }, [stages])
  const getStageName = getStageNameProp ?? defaultGetStageName

  const text = formatEventText(event, getAgentName, getStageName)
  if (!text) return null

  // stage_changed / task_created 的 content（auto_comment / 任务描述）使用 CommentCard 展示
  const content =
    event.type === 'stage_changed' || event.type === 'task_created'
      ? (event as { content?: string }).content
      : undefined

  // 构造 CommentEvent 对象用于 CommentCard 展示
  const contentAsComment: CommentEvent | null = content
    ? {
        id: event.id,
        task_id: event.task_id,
        type: 'comment',
        author_id: event.author_id,
        author_type: event.author_type,
        created_at: event.created_at,
        content,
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
          <CommentCard comment={contentAsComment} />
        </div>
      )}
    </div>
  )
})

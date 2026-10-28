import type { TaskEvent } from '../schemas/task-events'
import type { SessionEntry } from '../session/types'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

export interface ReplyReminderState {
  agentIds: number[]
  strong: number
  soft: number
}
export const STRONG_REMINDER =
  '⚠️ 本任务（#{taskId}）有 {count} 条评论未回复。终端输出的文字别人看不到。请用 beecodeai comment create 在本任务内按系统提示词「事事有回应」的要求，根据评论内容给出对应的实质回应（不是"收到"）。若评论要求固定回复内容或格式，严格原样回复，不要追加说明。'
export const SOFT_REMINDER =
  'ℹ️ 本任务（#{taskId}）有 {count} 条评论未 @ 你。先看内容是否涉及你的工作（你写的代码、你的分工），再决定是否回复：涉及则按「事事有回应」要求用 beecodeai comment create 在本任务内回复；明显与你无关的可不回应。'

function state(entry: SessionEntry): ReplyReminderState {
  if (!entry.replyReminder) entry.replyReminder = { agentIds: [], strong: 0, soft: 0 }
  return entry.replyReminder
}
export function updateReplyReminderMembers(entry: SessionEntry, agentIds: number[]): void {
  state(entry).agentIds = [...agentIds]
}
/** 只有这些事件预期要用一条评论回复；通知类事件不进入回复提醒计数。 */
const REPLY_REQUIRED_EVENT_TYPES = new Set<TaskEvent['type']>([
  'comment',
  'workflow_action',
  'auto_follow_up',
])

export function requiresCommentReply(event: TaskEvent): boolean {
  // accept 是审查意见，不是要求对方回复的评论；reject 仍需要处理。
  if ('workflowAction' in event && event.workflowAction === 'accept') return false
  return REPLY_REQUIRED_EVENT_TYPES.has(event.type)
}

export function observeReplyReminderEvents(entry: SessionEntry, events: TaskEvent[]): void {
  const current = state(entry)
  for (const event of events) {
    const isSelf = event.authorType === 'agent' && event.authorId === entry.agentId
    // 轻回复不计入未回复评论；自己发的轻回复照常清零（它也是对本轮评论的闭环）。
    if (event.type === 'reaction') {
      if (isSelf) {
        current.strong = 0
        current.soft = 0
      }
      continue
    }
    const content =
      'content' in event && typeof event.content === 'string' ? event.content.trim() : ''
    if (!content) continue
    if (isSelf) {
      current.strong = 0
      current.soft = 0
      continue
    }
    // 只统计预期要用评论回复的事件；child_event、pull_request_merged 等通知不计。
    if (!requiresCommentReply(event)) continue
    const strong =
      current.agentIds.length === 1 || extractMentionedAgentIds(content).includes(entry.agentId)
    if (strong) current.strong += 1
    else current.soft += 1
  }
}
export function buildReplyReminder(entry: SessionEntry): string | null {
  const current = state(entry)
  const total = current.strong + current.soft
  if (total === 0) return null
  return (current.strong > 0 ? STRONG_REMINDER : SOFT_REMINDER)
    .replace('{taskId}', String(entry.taskId))
    .replace('{count}', String(total))
}

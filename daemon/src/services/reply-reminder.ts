import type { TaskEvent } from '../schemas/task-events'
import type { SessionEntry } from '../session/types'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

/** 一批待提醒的未回复事件；提醒发出后这一批清空，新事件形成下一批。 */
export interface PendingReplyEvent {
  id: number
  /** true = @ 了你或单 Agent 任务（必须回复）；false = 未 @ 你（按内容判断）。 */
  strong: boolean
}
export interface ReplyReminderState {
  agentIds: number[]
  pending: PendingReplyEvent[]
}
export const STRONG_REMINDER =
  '⚠️ 本任务有 {count} 条评论未回复（你之前已经收到并读过，事件：{eventIds}）。终端输出的文字别人看不到，请用 beecodeai comment create 按系统提示词「事事有回应」的要求，根据评论内容给出对应的实质回应。'
export const SOFT_REMINDER =
  'ℹ️ 本任务有 {count} 条评论未 @ 你（你之前已经收到并读过，事件：{eventIds}）。先看内容是否涉及你的工作（你写的代码、你的分工），再决定是否回复：涉及则按系统提示词「事事有回应」的要求用 beecodeai comment create 回复；明显与你无关的，不必回复。'

function state(entry: SessionEntry): ReplyReminderState {
  if (!entry.replyReminder) entry.replyReminder = { agentIds: [], pending: [] }
  return entry.replyReminder
}
export function updateReplyReminderMembers(entry: SessionEntry, agentIds: number[]): void {
  state(entry).agentIds = [...agentIds]
}
/** 只有这些事件预期要用一条评论回复；通知类事件不进入回复提醒。 */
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
        current.pending = []
      }
      continue
    }
    const content =
      'content' in event && typeof event.content === 'string' ? event.content.trim() : ''
    if (!content) continue
    if (isSelf) {
      current.pending = []
      continue
    }
    // 只统计预期要用评论回复的事件；child_event、pull_request_merged 等通知不计。
    if (!requiresCommentReply(event)) continue
    // 同一事件在上一批未提交时会被重新投递；按 id 去重，避免同一批里出现重复项。
    if (current.pending.some((item) => item.id === event.id)) continue
    const strong =
      current.agentIds.length === 1 || extractMentionedAgentIds(content).includes(entry.agentId)
    current.pending.push({ id: event.id, strong })
  }
}

/** 提醒已入队：这一批不再重复提醒；之后新到的事件才形成下一批。 */
export function clearReplyReminderPending(entry: SessionEntry): void {
  state(entry).pending = []
}

export function buildReplyReminder(entry: SessionEntry): string | null {
  const current = state(entry)
  if (current.pending.length === 0) return null
  const eventIds = current.pending.map((item) => item.id).join('、')
  return (
    (current.pending.some((item) => item.strong) ? STRONG_REMINDER : SOFT_REMINDER)
      .replace('{count}', String(current.pending.length))
      // 用函数替换：ID 列表是拼接结果，不能被当成 replace 的替换模式。
      .replace('{eventIds}', () => eventIds)
  )
}

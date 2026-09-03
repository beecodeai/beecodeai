import type { TaskEvent } from '../schemas/task-events'
import type { SessionEntry } from '../session/types'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

export interface ReplyReminderState {
  agentIds: number[]
  strong: number
  soft: number
}
export const PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS = 1_000
export const STRONG_REMINDER =
  '⚠️ 你有 N 条评论未回复。终端输出的文字别人看不到。请用 beecodeai comment create 按系统提示词「事事有回应」的要求，根据评论内容给出对应的实质回应（不是"收到"）。若评论要求固定回复内容或格式，严格原样回复，不要追加说明。'
export const SOFT_REMINDER =
  'ℹ️ 有 N 条评论未 @ 你。先看内容是否涉及你的工作（你写的代码、你的分工），再决定是否回复：涉及则按「事事有回应」要求用 beecodeai comment create 回复；明显与你无关的可不回应。'

function state(entry: SessionEntry): ReplyReminderState {
  if (!entry.replyReminder) entry.replyReminder = { agentIds: [], strong: 0, soft: 0 }
  return entry.replyReminder
}
export function cancelDelayedReplyReminder(entry: SessionEntry): void {
  if (!entry.delayedReplyReminder) return
  clearTimeout(entry.delayedReplyReminder)
  entry.delayedReplyReminder = undefined
}
export function schedulePiInterruptedReplyReminder(entry: SessionEntry): void {
  cancelDelayedReplyReminder(entry)
  const timer = setTimeout(() => {
    if (entry.delayedReplyReminder !== timer) return
    entry.delayedReplyReminder = undefined
    if (entry.turnQueue.isClosed()) return
    const reminder = buildReplyReminder(entry)
    if (!reminder) return
    entry.replyReminderSent = true
    try {
      entry.turnQueue.push({ kind: 'synthetic-prompt', text: reminder, source: 'reply-reminder' })
    } catch {
      // turnQueue raced with close; the delayed reminder is no longer deliverable.
    }
  }, PI_INTERRUPTED_REPLY_REMINDER_DELAY_MS)
  timer.unref?.()
  entry.delayedReplyReminder = timer
}
export function updateReplyReminderMembers(entry: SessionEntry, agentIds: number[]): void {
  state(entry).agentIds = [...agentIds]
}
export function observeReplyReminderEvents(entry: SessionEntry, events: TaskEvent[]): void {
  if (
    events.some(
      (event) => 'content' in event && typeof event.content === 'string' && event.content.trim(),
    )
  ) {
    cancelDelayedReplyReminder(entry)
  }
  const current = state(entry)
  for (const event of events) {
    const content =
      'content' in event && typeof event.content === 'string' ? event.content.trim() : ''
    if (!content) continue
    if (event.authorType === 'agent' && event.authorId === entry.agentId) {
      current.strong = 0
      current.soft = 0
      continue
    }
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
  return (current.strong > 0 ? STRONG_REMINDER : SOFT_REMINDER).replace('N', String(total))
}

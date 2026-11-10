import type { BriefingDueResponse } from '../session-manager/server-client-contract'

/**
 * 收口提醒的情况键：同一 state + 同一锚点只提醒一次。
 * 锚点：missing 用最后一条用户事件，其余用呈报事件 id。
 */
export interface BriefingReminderKey {
  state: BriefingDueResponse['state']
  eventId: number
}

/**
 * 收口提醒（task 44295；按角色分派见 task 44787）。
 *
 * 这是系统提醒，不是呈报；只补 Agent 看不到的运行时事实。
 * 动作统一交给系统提示词：该发就按系统提示词要求呈报，该审就按系统提示词要求审查。
 * 责任人已停下时，提醒收到的会话去提醒责任人——它发的评论就是唤醒责任人的新事件。
 */
const MISSING_REMINDER =
  '系统提示：本任务（{taskId}）的所有 Agent 都已停下，用户还没收到这一轮的呈报；按系统提示词要求呈报 @ 用户。'
const REVIEWING_REMINDER =
  '系统提示：本任务（{taskId}）有一份呈报待审（事件 {briefingEventId}）；按系统提示词要求审查。'
const REWORK_REMINDER =
  '系统提示：本任务（{taskId}）的呈报需要重做（事件 {briefingEventId}，之后已有 {commentsSinceBriefing} 条评论）；按系统提示词要求重新呈报 @ 用户。'

/** 责任人不是收件人：由收件人去提醒责任人，不代做。 */
const ASK_EXECUTOR_MISSING_REMINDER =
  '系统提示：本任务（{taskId}）本轮的呈报还没发，由执行者发；执行者已停下，只有新事件能唤醒它。发一条评论 @ 它提醒即可。'
const ASK_EXECUTOR_REWORK_REMINDER =
  '系统提示：本任务（{taskId}）的呈报需要重做（事件 {briefingEventId}，之后已有 {commentsSinceBriefing} 条评论），由执行者重发；执行者已停下，只有新事件能唤醒它。发一条评论 @ 它提醒即可。'
const ASK_REVIEWER_REMINDER =
  '系统提示：本任务（{taskId}）有一份呈报待审（事件 {briefingEventId}），由审查者审；审查者已停下，只有新事件能唤醒它。发一条评论 @ 它提醒即可。'

export function buildBriefingReminder(taskId: number, result: BriefingDueResponse): string | null {
  const task = String(taskId)

  // Server 已按"状态 × 角色"定好该发哪种提醒（见 server/src/task-briefing-routes.ts），这里只选文案。
  if (result.reminder === null) return null

  if (result.reminder === 'ask-executor') {
    if (result.state === 'rework' && result.briefingEventId === null) return null
    const template =
      result.state === 'rework' ? ASK_EXECUTOR_REWORK_REMINDER : ASK_EXECUTOR_MISSING_REMINDER
    return template
      .replace('{taskId}', task)
      .replace('{briefingEventId}', String(result.briefingEventId ?? ''))
      .replace('{commentsSinceBriefing}', String(result.commentsSinceBriefing))
  }

  if (result.reminder === 'ask-reviewer') {
    if (result.briefingEventId === null) return null
    return ASK_REVIEWER_REMINDER.replace('{taskId}', task).replace(
      '{briefingEventId}',
      String(result.briefingEventId),
    )
  }

  switch (result.state) {
    case 'missing':
      return MISSING_REMINDER.replace('{taskId}', task)
    case 'reviewing': {
      if (result.briefingEventId === null) return null
      return REVIEWING_REMINDER.replace('{taskId}', task).replace(
        '{briefingEventId}',
        String(result.briefingEventId),
      )
    }
    case 'rework': {
      if (result.briefingEventId === null) return null
      return REWORK_REMINDER.replace('{taskId}', task)
        .replace('{briefingEventId}', String(result.briefingEventId))
        .replace('{commentsSinceBriefing}', String(result.commentsSinceBriefing))
    }
    default:
      return null
  }
}

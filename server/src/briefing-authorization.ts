import { and, eq } from 'drizzle-orm'
import { taskEvents } from './db/schema.js'
import { ErrorCode, RpcError } from './errors.js'
import { extractMentions } from './markdown-mentions.js'
import type { Author, LockedTask, TaskTransaction } from './task-events.js'

/**
 * 谁能直接对用户说话（task 44796）。
 *
 * 评论 @ 用户必须用指针锚定一条"可回复的消息"：
 * - 用户写的、有正文的评论；
 * - 任意流程动作事件（不限作者、不要求正文）——父子任务的阶段事件作者可能是 Agent，confirm 通常没有正文；
 * - 自动跟进提醒。
 * 任务创建、轻回复、任务关闭、PR 合并等都不能当锚点。
 * 重复任务触发（task_triggered）也不在锚点里：完成后的汇报走验收呈报，不借触发事件发普通评论。
 *
 * 执行者是默认发言人，只要有锚点就能 @ 用户；审查者和其他 Agent 还要求锚点正文直接 @ 过它本人。
 * 非本任务会话的 Agent（分身是独立 Agent）不能对本任务的用户说话。
 * 提案/验收是流程发起，必须 @ 用户且只有执行者能提交，不走这里。
 */
const BRIEFING_DENIED =
  '要 @ 用户，请用 --reaction-to 锚定一条可回复消息（用户评论、流程动作、自动跟进）；提案/验收呈报不用锚点。审查者和其他 Agent 还要求那条消息 @ 过自己。'

type Anchor = {
  type: string
  authorType: string
  content: string | null
}

function isAnchorAllowed(anchor: Anchor): boolean {
  if (anchor.type === 'workflow_action' || anchor.type === 'auto_follow_up') return true
  return (
    anchor.type === 'comment' &&
    anchor.authorType === 'user' &&
    (anchor.content ?? '').trim().length > 0
  )
}

async function loadAnchor(
  tx: TaskTransaction,
  taskId: number,
  eventId: number,
): Promise<Anchor | null> {
  const [anchor] = await tx
    .select({
      type: taskEvents.type,
      authorType: taskEvents.authorType,
      content: taskEvents.content,
    })
    .from(taskEvents)
    .where(and(eq(taskEvents.id, eventId), eq(taskEvents.taskId, taskId)))
    .limit(1)
  return anchor ?? null
}

export async function assertCanBriefUser(
  tx: TaskTransaction,
  task: LockedTask,
  author: Author,
  input: { reactionToEventId?: number | undefined; workflowAction?: string | undefined },
  mentionedUserIds: number[],
): Promise<void> {
  if (author.type !== 'agent') return
  // 只看正文里有没有 @ 用户，不判断账号状态。
  if (mentionedUserIds.length === 0) return
  if (input.workflowAction === 'proposal' || input.workflowAction === 'acceptance') return

  // 分身是独立 Agent：从别的任务会话发来的评论不能 @ 本任务的用户。
  if (author.taskId !== task.id)
    throw new RpcError(ErrorCode.BriefingNotAllowed, '只有本任务会话里的 Agent 才能 @ 用户。')

  // 审查动作的指针用于被审呈报，不能拿来 @ 用户。
  if (input.workflowAction === 'accept' || input.workflowAction === 'reject')
    throw new RpcError(ErrorCode.BriefingNotAllowed, '审查动作不能 @ 用户；结论写在审查评论里。')

  const anchor =
    input.reactionToEventId === undefined
      ? null
      : await loadAnchor(tx, task.id, input.reactionToEventId)
  if (anchor === null || !isAnchorAllowed(anchor))
    throw new RpcError(ErrorCode.BriefingNotAllowed, BRIEFING_DENIED)

  const executorId = task.executorAgentId
  const isExecutor = executorId !== null && executorId === author.id
  // 审查者和其他 Agent 只能回复那条 @ 过自己的消息。
  if (!isExecutor && !extractMentions(anchor.content ?? '').agentIds.includes(author.id))
    throw new RpcError(ErrorCode.BriefingNotAllowed, BRIEFING_DENIED)
}

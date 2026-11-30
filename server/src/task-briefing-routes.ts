import { and, count, desc, eq, gt, inArray, isNull, like, lt, ne, or } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { assertSessionComputer } from './computer-principal.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { computers, sessions, taskEvents, tasks, teams } from './db/schema.js'
import { extractMentions } from './markdown-mentions.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { activeUserIdsInOrder } from './task-collaboration.js'

const requestSchema = z.object({ sessionId: IdSchema })
/** 呈报识别按 id 从新到旧分页扫描，每页条数。 */
const BRIEFING_PAGE_SIZE = 100
/** 呈报之后评论达到这个数即为反复：1 条正常，2 条一轮澄清，3 条开始重新呈报。 */
const REWORK_COMMENT_THRESHOLD = 3
/** 会重置「本轮」的用户事件类型；用户轻回复不算新一轮。 */
const HUMAN_EVENT_TYPES = ['comment', 'workflow_action', 'task_created', 'task_reopened'] as const
const BRIEFING_STATES = ['missing', 'reviewing', 'rework', 'settled'] as const
type BriefingState = (typeof BRIEFING_STATES)[number]
/** 该发哪种提醒：责任人自己去做（report / review），其他会话去提醒责任人（ask-*）。 */
const BRIEFING_REMINDERS = ['report', 'review', 'ask-executor', 'ask-reviewer'] as const
type BriefingReminder = (typeof BRIEFING_REMINDERS)[number] | null

/**
 * afterEventId 之后最新一份呈报：Agent 评论 + 至少一个直接 @ 的 active 用户。
 *
 * - 带正文的 accept / reject 也是 comment，用 workflowAction 排除：它们不是新呈报。
 * - 只 @ 到停用用户的评论不算呈报：accept 时不会通知任何人。
 */
async function latestBriefingAfter(
  db: ReturnType<typeof sql>,
  taskId: number,
  afterEventId: number,
): Promise<number | null> {
  let cursor: number | undefined
  while (true) {
    const rows = await db
      .select({ id: taskEvents.id, content: taskEvents.content })
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.taskId, taskId),
          eq(taskEvents.type, 'comment'),
          eq(taskEvents.authorType, 'agent'),
          or(
            isNull(taskEvents.workflowAction),
            inArray(taskEvents.workflowAction, ['proposal', 'acceptance']),
          ),
          gt(taskEvents.id, afterEventId),
          ...(cursor === undefined ? [] : [lt(taskEvents.id, cursor)]),
          like(taskEvents.content, '%mention://user/%'),
        ),
      )
      .orderBy(desc(taskEvents.id))
      .limit(BRIEFING_PAGE_SIZE)

    const parsed = rows.flatMap((row) => {
      const userIds = row.content ? extractMentions(row.content).userIds : []
      return userIds.length > 0 ? [{ id: row.id, userIds }] : []
    })
    if (parsed.length > 0) {
      const active = new Set(
        await activeUserIdsInOrder(
          db,
          parsed.flatMap((item) => item.userIds),
        ),
      )
      for (const item of parsed) {
        if (item.userIds.some((userId) => active.has(userId))) return item.id
      }
    }
    if (rows.length < BRIEFING_PAGE_SIZE) return null
    cursor = rows[rows.length - 1]!.id
  }
}

/**
 * turn 终态收口检查：本任务其他 Agent 都停下时，当前呈报是否需要动作。
 *
 * 状态（先看距离，再看审查）：
 * - missing：本轮没有呈报 → 按系统提示词要求呈报；
 * - reviewing：有呈报、未审、呈报之后评论 <3 → 按系统提示词要求审查；
 * - rework：呈报被退回，或呈报之后评论 ≥3 → 按系统提示词要求重新呈报；
 * - settled：已审且评论 <3，或任务已关闭/已完成 → 不提醒。
 *
 * 距离按呈报在时间线上的发出位置算：卡片位置由发出事件决定，accept 不改变位置。
 */
export const briefingDueHandler: RpcHandler = async (ctx, raw) => {
  const p = parse(requestSchema, raw)
  const db = sql(ctx)
  await assertSessionComputer(ctx, p.sessionId)

  const [row] = await db
    .select({
      taskId: sessions.taskId,
      agentId: sessions.agentId,
      status: tasks.status,
      workflowStage: tasks.workflowStage,
      executorAgentId: tasks.executorAgentId,
      reviewerAgentId: tasks.reviewerAgentId,
      teamIsSystem: teams.isSystem,
    })
    .from(sessions)
    .innerJoin(tasks, eq(tasks.id, sessions.taskId))
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .where(eq(sessions.id, p.sessionId))
    .limit(1)
  if (!row) throw new RpcError('InternalError', 'Canonical session relationship is broken')

  // 隐藏 system 团队（自检任务）不发面向用户的呈报提醒：自检没有用户，
  // 提醒会把它拉起第二回合，与自检 stop 竞态。
  if (row.status !== 'open' || row.workflowStage === 'done' || row.teamIsSystem) {
    return {
      due: false,
      state: 'settled' as BriefingState,
      reminder: null,
      briefingEventId: null,
      humanEventId: 0,
      commentsSinceBriefing: 0,
    }
  }

  // 同任务其他在岗会话是否真的在跑：状态在跑且电脑隧道可达。离线电脑不算，
  // 否则一台电脑掉线会把收口永久压住。
  const running = await db
    .select({ computerId: sessions.computerId, lastSeenAt: computers.lastSeenAt })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(
      and(
        eq(sessions.taskId, row.taskId),
        eq(sessions.desiredState, 'active'),
        ne(sessions.id, p.sessionId),
        inArray(sessions.lastStatus, ['preparing', 'turn_running']),
      ),
    )
  const otherAgentsRunning = running.some(
    (item) =>
      deriveComputerReachability(
        item.lastSeenAt === null ? null : Number(item.lastSeenAt),
        ctx.deps.daemonTransport.isReachable(Number(item.computerId)),
      ) === 'online',
  )

  // 责任人：要呈报的是执行者（缺位时取审查者），待审的是审查者（缺位时取执行者）。
  // 责任人自己拿到"去做"的提醒；其他任何会话拿到"去提醒责任人"的提醒——只提醒，不代做。
  const reminderFor = (state: BriefingState): BriefingReminder => {
    if (state === 'settled') return null
    let owner: number | null = null
    if (state === 'reviewing') {
      owner = row.reviewerAgentId ?? row.executorAgentId
    } else {
      owner = row.executorAgentId ?? row.reviewerAgentId
    }
    if (owner === null) return null
    if (state === 'reviewing') {
      if (row.agentId === owner) return 'review'
      return 'ask-reviewer'
    }
    if (row.agentId === owner) return 'report'
    return 'ask-executor'
  }

  const respond = (
    state: BriefingState,
    briefingEventId: number | null,
    humanEventId: number,
    commentsSinceBriefing: number,
  ) => {
    const reminder = reminderFor(state)
    return {
      due: reminder !== null && !otherAgentsRunning,
      state,
      reminder,
      briefingEventId,
      humanEventId,
      commentsSinceBriefing,
    }
  }

  // 本轮起点：最后一条用户事件。用户轻回复不重置。
  const [human] = await db
    .select({ id: taskEvents.id })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, row.taskId),
        eq(taskEvents.authorType, 'user'),
        inArray(taskEvents.type, [...HUMAN_EVENT_TYPES]),
      ),
    )
    .orderBy(desc(taskEvents.id))
    .limit(1)
  const humanEventId = human?.id ?? 0

  const briefingEventId = await latestBriefingAfter(db, row.taskId, humanEventId)
  if (briefingEventId === null) {
    return respond('missing', null, humanEventId, 0)
  }

  const [countRow] = await db
    .select({ value: count() })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, row.taskId),
        eq(taskEvents.type, 'comment'),
        gt(taskEvents.id, briefingEventId),
      ),
    )
  const commentsSinceBriefing = Number(countRow?.value ?? 0)

  // 先看距离：已经反复过的呈报直接要求重做，不再浪费一轮 accept。
  if (commentsSinceBriefing >= REWORK_COMMENT_THRESHOLD) {
    return respond('rework', briefingEventId, humanEventId, commentsSinceBriefing)
  }

  // 距离内再看审查：accept 可能是空 reaction（无正文），也可能是带正文的 comment。
  const [review] = await db
    .select({ workflowAction: taskEvents.workflowAction })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, row.taskId),
        eq(taskEvents.reactionToEventId, briefingEventId),
        inArray(taskEvents.workflowAction, ['accept', 'reject']),
      ),
    )
    .orderBy(desc(taskEvents.id))
    .limit(1)

  if (review?.workflowAction === 'reject') {
    return respond('rework', briefingEventId, humanEventId, commentsSinceBriefing)
  }
  if (review?.workflowAction === 'accept') {
    return respond('settled', briefingEventId, humanEventId, commentsSinceBriefing)
  }
  return respond('reviewing', briefingEventId, humanEventId, commentsSinceBriefing)
}

export function registerTaskBriefingRoutes(register: Register) {
  register('daemon/task/briefingDue', briefingDueHandler)
}

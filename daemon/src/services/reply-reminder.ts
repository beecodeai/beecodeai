/**
 * Reply Reminder — 检测 Agent 是否回复了待回复评论，未回复则构造提醒
 *
 * 当 Agent 一轮干完准备收工时，检查是否有"待回复"的评论
 * （来自 Boss 或其他 Agent 的带内容事件），若有且 Agent 本 turn 未回复，
 * 则构造提醒文本，由上层（sink-factory）注入新 turn。
 *
 * 核心规则（统一表述）：
 * - 单 Agent 任务：每条评论隐式 @ 唯一 Agent → STRONG
 * - 多 Agent 任务：评论中 @ 了当前 Agent → STRONG，未 @ → SOFT
 *
 * 安全机制：
 * - DB 异常 → fail-open 返回 null（提醒失败不卡死 Agent）
 * - replyReminderSent flag 由上层管理（等价 stop_hook_active 防死循环）
 *
 * 本模块是纯查询函数族，不依赖任何 Runtime SDK。
 *
 * 相关任务：beecodeai-daemon_112, beecodeai-daemon_228
 */

import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { getDatabase } from '../db/database'
import { taskEvents } from '../db/schema'
import { getTask } from '../db/tasks'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

// ============================================================================
// Types
// ============================================================================

/** 从 DB 查出的待回复评论 */
export interface UnrepliedComment {
  id: number
  content: string
}

/** 分类结果 */
export interface ClassificationResult {
  strong: number
  soft: number
}

// ============================================================================
// DB 查询
// ============================================================================

/**
 * 查询该 agent 在 task_events 中最后一次"带内容"事件的 id。
 *
 * "带内容" = content IS NOT NULL AND content != ''。
 * 不限制 type，覆盖 comment / task_created / stage_changed(auto_comment) 等。
 */
export function getLastAgentReplyId(taskId: string, agentId: string): number {
  try {
    const db = getDatabase()
    const row = db
      .select({ maxId: sql<number>`COALESCE(MAX(${taskEvents.id}), 0)` })
      .from(taskEvents)
      .where(
        and(
          eq(taskEvents.taskId, taskId),
          eq(taskEvents.authorId, agentId),
          sql`${taskEvents.content} IS NOT NULL`,
          sql`${taskEvents.content} != ''`,
        ),
      )
      .get() as { maxId: number } | undefined
    return row?.maxId ?? 0
  } catch {
    return 0
  }
}

/**
 * 查询比 lastReplyId 更新的"带内容"事件（排除当前 agent 自己的）。
 */
export function getUnrepliedComments(
  taskId: string,
  agentId: string,
  lastReplyId: number,
): UnrepliedComment[] {
  const db = getDatabase()
  const rows = db
    .select({
      id: taskEvents.id,
      content: taskEvents.content,
    })
    .from(taskEvents)
    .where(
      and(
        eq(taskEvents.taskId, taskId),
        sql`${taskEvents.content} IS NOT NULL`,
        sql`${taskEvents.content} != ''`,
        // 排除自己的事件：author_id 为 null（Boss/system）或非当前 agent
        sql`(${taskEvents.authorId} IS NULL OR ${taskEvents.authorId} != ${agentId})`,
        gt(taskEvents.id, lastReplyId),
      ),
    )
    .orderBy(asc(taskEvents.id))
    .all() as Array<{ id: number; content: string | null }>

  return rows
    .filter((r): r is UnrepliedComment => typeof r.content === 'string' && r.content.length > 0)
    .map((r) => ({ id: r.id, content: r.content }))
}

// ============================================================================
// 分类逻辑
// ============================================================================

/**
 * 判断一条评论是否 @ 了当前 agent。
 *
 * 单 Agent 任务：每条评论视为隐式 @ 唯一 agent → 总是 true。
 * 多 Agent 任务：用 extractMentionedAgentIds 解析 mention 链接。
 */
export function isMentionedOrSoleAgent(
  content: string,
  agentId: string,
  isSoleAgent: boolean,
): boolean {
  if (isSoleAgent) return true
  const mentionedIds = extractMentionedAgentIds(content)
  return mentionedIds.includes(agentId)
}

/**
 * 对待回复评论分类，返回 STRONG 和 SOFT 的数量。
 */
export function classifyComments(
  comments: UnrepliedComment[],
  agentId: string,
  isSoleAgent: boolean,
): ClassificationResult {
  let strong = 0
  let soft = 0

  for (const c of comments) {
    if (isMentionedOrSoleAgent(c.content, agentId, isSoleAgent)) {
      strong++
    } else {
      soft++
    }
  }

  return { strong, soft }
}

// ============================================================================
// 提醒文案
// ============================================================================

export const STRONG_REMINDER =
  '⚠️ 你有 N 条评论未回复。终端输出的文字别人看不到。请用 beecodeai comment create 按系统提示词「事事有回应」的要求，根据评论内容给出对应的实质回应（不是"收到"）。回应后再继续。'

export const SOFT_REMINDER =
  'ℹ️ 有 N 条评论未 @ 你。先看内容是否涉及你的工作（你写的代码、你的分工），再决定是否回复：涉及则按「事事有回应」要求用 beecodeai comment create 回复；明显与你无关的可不回应。'

// ============================================================================
// 主查询函数
// ============================================================================

/**
 * 检查当前 agent 是否有待回复评论，如有则构造提醒文本。
 *
 * 供 Runtime 无关的上层（sink-factory）调用。DB 异常时返回 null（fail-open）。
 *
 * @param taskId - 当前任务 ID
 * @param agentId - 当前 Agent ID
 * @returns 提醒文本（需要提醒时），或 null（无需提醒 / DB 异常）
 */
export function checkReplyReminder(taskId: string, agentId: string): string | null {
  if (!taskId || !agentId) return null

  let unreplied: UnrepliedComment[]
  let isSoleAgent: boolean

  try {
    const db = getDatabase()
    const task = getTask(db, taskId)
    if (!task) return null

    isSoleAgent = task.agent_ids.length === 1

    const lastReplyId = getLastAgentReplyId(taskId, agentId)
    unreplied = getUnrepliedComments(taskId, agentId, lastReplyId)
  } catch {
    // DB 异常 → fail-open 放行
    return null
  }

  if (unreplied.length === 0) return null

  const { strong, soft } = classifyComments(unreplied, agentId, isSoleAgent)
  const total = strong + soft

  const reminder =
    strong > 0
      ? STRONG_REMINDER.replace('N', String(total))
      : SOFT_REMINDER.replace('N', String(total))

  return reminder
}

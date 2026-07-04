/**
 * Stop Hook — 检测 Agent 是否回复了待回复评论，未回复则提醒
 *
 * 当 Agent 一轮干完准备收工时，Stop hook 检查是否有"待回复"的评论
 * （来自 Boss 或其他 Agent 的带内容事件），若有且 Agent 本 turn 未回复，
 * 则 block 收工并注入提醒，让 Agent 继续并回复。
 *
 * 核心规则（统一表述）：
 * - 单 Agent 任务：每条评论隐式 @ 唯一 Agent → STRONG
 * - 多 Agent 任务：评论中 @ 了当前 Agent → STRONG，未 @ → SOFT
 *
 * 安全机制：
 * - stop_hook_active=true → 无条件放行（SDK 防死循环保险）
 * - DB 异常 → fail-open 放行（提醒失败不卡死 Agent）
 *
 * 相关任务：beecodeai-daemon_112
 */

import type {
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  StopHookInput,
} from '@anthropic-ai/claude-agent-sdk'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { getDatabase } from '../db/database'
import { taskEvents } from '../db/schema'
import { getTask } from '../db/tasks'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

// ============================================================================
// Types
// ============================================================================

/** 从 DB 查出的待回复评论 */
interface UnrepliedComment {
  id: number
  content: string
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
function getLastAgentReplyId(taskId: string, agentId: string): number {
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
 *
 * 返回事件列表，供分类逻辑使用。
 */
function getUnrepliedComments(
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
function isMentionedOrSoleAgent(content: string, agentId: string, isSoleAgent: boolean): boolean {
  if (isSoleAgent) return true
  const mentionedIds = extractMentionedAgentIds(content)
  return mentionedIds.includes(agentId)
}

/**
 * 对待回复评论分类，返回 STRONG 和 SOFT 的数量。
 */
function classifyComments(
  comments: UnrepliedComment[],
  agentId: string,
  isSoleAgent: boolean,
): { strong: number; soft: number } {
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

const STRONG_REMINDER =
  '⚠️ 你有 N 条评论未回复。终端输出的文字别人看不到，请用 beecodeai comment create 回复。'

const SOFT_REMINDER =
  'ℹ️ 有 N 条未 @ 你的评论，请检查是否需要回复。需要时用 beecodeai comment create（终端输出别人看不到）；确认无需回复则直接再次收工即可。'

// ============================================================================
// Hook 工厂
// ============================================================================

/**
 * 创建 Stop Hook 回调，检测 Agent 是否回复了待回复评论。
 *
 * 在 Agent 准备收工（Stop 事件）时触发：
 * - 仅在主线程检查（通过 stop_hook_active 机制兜底）
 * - stop_hook_active=true → 无条件放行（SDK 防死循环保险，第二次 Stop 放行）
 * - DB 异常 → fail-open 放行
 * - 无待回复 → 放行
 * - 有 STRONG（被 @ 或单 Agent）→ block + 强提醒
 * - 全 SOFT → block + 软提醒
 *
 * @param taskId - 当前任务 ID，闭包注入
 * @param agentId - 当前 Agent ID，闭包注入（StopHookInput 取不到）
 */
export function createReplyReminderStopHook(taskId: string, agentId: string): HookCallback {
  return async (input, _toolUseID, _options): Promise<HookJSONOutput> => {
    const hookInput = input as StopHookInput

    // Gate 1: stop_hook_active 兜底 —— 第二次 Stop 无条件放行（防死循环）
    // 必须放在最前，无差别放行（强/软都一样），避免 Agent 被反复 block
    if (hookInput.stop_hook_active) return {}

    let unreplied: UnrepliedComment[]
    let isSoleAgent: boolean

    try {
      // Gate 2: 查 task —— 不存在则放行
      const task = getTask(getDatabase(), taskId)
      if (!task) return {}

      isSoleAgent = task.agent_ids.length === 1

      // Gate 3: 查待回复评论
      const lastReplyId = getLastAgentReplyId(taskId, agentId)
      unreplied = getUnrepliedComments(taskId, agentId, lastReplyId)
    } catch {
      // Gate 4: DB 异常 → fail-open 放行（提醒失败不卡死 Agent）
      return {}
    }

    // Gate 5: 无待回复 → 放行
    if (unreplied.length === 0) return {}

    // 分类
    const { strong, soft } = classifyComments(unreplied, agentId, isSoleAgent)
    const total = strong + soft

    // 构造提醒文案
    const reminder =
      strong > 0
        ? STRONG_REMINDER.replace('N', String(total))
        : SOFT_REMINDER.replace('N', String(total))

    return {
      decision: 'block',
      reason: reminder,
      systemMessage: reminder,
    }
  }
}

/**
 * 构造 Stop hook 的 HookCallbackMatcher 列表。
 *
 * Stop 是非工具事件，不需要 matcher（与 PreToolUse 不同）。
 * agentId 为空时返回空数组（无 agent 上下文，无法判断）。
 *
 * @param taskId - 当前任务 ID
 * @param agentId - 当前 Agent ID
 * @returns 包含 Stop hook 的数组，或空数组
 */
export function buildReplyReminderStopHooks(
  taskId: string,
  agentId: string,
): HookCallbackMatcher[] {
  if (!agentId) return []

  return [
    {
      // Stop 非工具事件，matcher 可选，省略以符合 SDK 文档建议
      hooks: [createReplyReminderStopHook(taskId, agentId)],
    },
  ]
}

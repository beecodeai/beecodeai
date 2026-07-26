/**
 * RPC Handlers — Comment CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 *
 * 投递机制：
 * - Comment 作为 TaskEvent 由 handleTaskEvent 处理
 * - handleTaskEvent 内部双写（写表 + push 到各 session TurnQueue）
 * - 所以这里只需调 handleTaskEvent，不再需要手动投递
 *
 * 引用提取：
 * - mentioned_agent_ids 由后端从 content 中自动提取（mention://agent/ 链接）
 * - 任务引用由后端从 content 中自动提取（mention://task/ 链接），自动创建 tasks_linked 事件
 */

import { eq } from 'drizzle-orm'
import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { tasks } from '../db/schema'
import { listSessions } from '../db/sessions'
import { getStage } from '../db/stages'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { ErrorCode, RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { CommentCreateParamsSchema, CommentListParamsSchema } from '../schemas/wire-inbound/comment'
import { CommentRowSchema } from '../schemas/wire-outbound/comments'
import { materializeCredentials } from '../services/credential-materializer'
import { ensureReferencedRepos } from '../services/referenced-repo-cloner'
import { ensureSessionOpen } from '../services/session-lifecycle'
import { ensureAgentSessionsStarted } from '../services/session-service'
import { writeSystemComment } from '../services/system-comment'
import { type PlannedAgentUpdate, planAgentChanges } from '../services/task-agent-changes'
import { filterExistingAgents } from '../utils/agent-validators'
import {
  extractAgentMentions,
  extractMentionedAgentIds,
  extractMentionedCredentialIds,
  extractMentionedRepoIds,
  extractMentionedTaskIds,
} from '../utils/markdown-mentions'
import { handleTaskEvent, listCommentEvents } from './task-event'

export const handleCommentList: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('comment/list', CommentListParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.task_id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  return listCommentEvents(db, params.task_id, params.after_id).map((c) =>
    CommentRowSchema.parse(c),
  )
}

export const handleCommentCreate: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('comment/create', CommentCreateParamsSchema, rawParams)

  const db = getDatabase()
  const task = getTask(db, params.task_id)
  if (!task) {
    throw new RpcError('TaskNotFound', '任务 不存在')
  }

  // ─── Stage 权限前置检查（如果指定了 stage） ───
  // 权限检查必须在任何事件创建之前，避免权限被拒绝时已经创建了 comment 事件
  let stageRow: ReturnType<typeof getStage> | undefined
  if (params.stage) {
    stageRow = getStage(db, params.stage)
    if (!stageRow) {
      throw new RpcError('StageNotFound', `阶段 "${params.stage}" 不存在`)
    }
    if (stageRow.boss_only && params.author_type === 'agent') {
      throw new RpcError('PermissionDenied', `阶段 "${params.stage}" 只能由 Boss 切换`)
    }
  }

  // 从 content 中自动提取 mentions（extractMentionedAgentIds 自动排除 @boss 等不可分配的 agent）
  const rawMentionedAgentIds = extractMentionedAgentIds(params.content)
  const roleMentions = extractAgentMentions(params.content).filter(
    (mention) => mention.role !== null,
  )
  if (roleMentions.length > 0 && params.author_type !== 'human') {
    throw new RpcError('PermissionDenied', '只有 Boss 可以指定职责')
  }
  const mentionedRoles = new Set<string>()
  for (const mention of roleMentions) {
    if (mentionedRoles.has(mention.role!)) {
      throw new RpcError(
        ErrorCode.DuplicateRoleMention,
        `角色 "${mention.role}" 在同一评论中重复指定`,
      )
    }
    mentionedRoles.add(mention.role!)
  }
  const mentionedAgentIds = filterExistingAgents(db, rawMentionedAgentIds, 'comment')
  const mentionedTaskIds = extractMentionedTaskIds(params.content)
  const mentionedCredentialIds = extractMentionedCredentialIds(params.content)

  // ─── 物化 credential（必须在事件推送前完成，避免 Agent 读取时文件未就绪）───
  if (mentionedCredentialIds.length > 0) {
    await materializeCredentials(db, params.task_id, mentionedCredentialIds)
  }

  // ─── 克隆引用代码库（同步完成，确保 Agent 读取事件时代码库已就绪）───
  // 有 cache 时 CoW 克隆接近瞬时，冷启动时首次全量 clone 可能较慢但必须等它完成。
  const mentionedRepoIds = extractMentionedRepoIds(params.content)
  if (mentionedRepoIds.length > 0) {
    try {
      await ensureReferencedRepos(db, params.task_id, mentionedRepoIds, task.repo_id)
    } catch (err) {
      console.error(`[comment] Failed to clone referenced repos for task ${params.task_id}:`, err)
      // 克隆失败不阻塞评论创建，event-consumer 格式化时会检查目录是否存在
    }
  }

  // ─── 创建主事件 ───
  // 如果指定了 stage 且阶段有变更 → 只发 stage_changed 事件（包含 content）
  // 否则 → 发 comment 事件
  const isStageSwitch = params.stage && task.stage !== params.stage
  const createdAt = Date.now()
  let mainEventId = 0

  if (isStageSwitch && stageRow) {
    // 计算需要自动分配的 agent
    const currentAgents = stageRow.mentioned_agent_ids.length
      ? (getTask(db, params.task_id)?.agent_ids ?? [])
      : []
    const rawStageAgentIds = stageRow.mentioned_agent_ids
    const validStageAgentIds = filterExistingAgents(db, rawStageAgentIds, 'comment')
    const agentsToAdd = validStageAgentIds.filter(
      (agentId: string) => !currentAgents.includes(agentId),
    )

    // 发射 stage_changed 事件（评论内容作为 content，一个事件搞定）
    const stageEvent: TaskEvent = {
      id: 0,
      task_id: params.task_id,
      type: 'stage_changed',
      author_id: params.author_id ?? null,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: createdAt,
      old_stage: task.stage,
      new_stage: params.stage ?? null,
      content: params.content, // 评论内容作为 stage_changed 的 content
      ...(agentsToAdd.length > 0 ? { add_agents: agentsToAdd } : {}),
    }
    const stageResult = await handleTaskEvent(stageEvent)
    mainEventId = stageResult.id

    // 启动自动分配的 agent session
    if (agentsToAdd.length > 0) {
      await ensureAgentSessionsStarted(ctx.registry, db, params.task_id, agentsToAdd, {
        onPrepareErrors: writeSystemComment,
      })
    }
  } else {
    // 普通 comment 事件
    const commentEvent: TaskEvent = {
      id: 0,
      task_id: params.task_id,
      type: 'comment',
      author_id: params.author_id ?? null,
      author_type: params.author_type,
      author_task_id: params.author_task_id ?? null,
      created_at: createdAt,
      content: params.content,
    }
    const commentResult = await handleTaskEvent(commentEvent)
    mainEventId = commentResult.id
  }

  // ─── 处理 mentioned agents 自动分配/恢复 ───
  // 规则（Boss 拍板）：
  //   Boss @agent → 分配新 agent + 唤醒待命 agent
  //   Agent @agent → 分配新 agent（不能唤醒待命 agent）
  if (mentionedAgentIds.length > 0) {
    const currentAgents = task.agent_ids
    const pausedAgents = task.paused_agent_ids
    const isBoss = params.author_type === 'human'

    const agentsToAdd: string[] = []
    const agentsToResume: string[] = []

    for (const agentId of mentionedAgentIds) {
      if (currentAgents.includes(agentId)) continue // 已 active，跳过

      if (pausedAgents.includes(agentId)) {
        if (isBoss) {
          agentsToResume.push(agentId) // 只有 Boss 能唤醒待命 agent
        }
        // Agent @ 待命 agent → 静默忽略（Boss 设的保护）
      } else {
        agentsToAdd.push(agentId) // 新 agent，谁都能分配
      }
    }

    const allAdded = [...agentsToAdd, ...agentsToResume]
    if (allAdded.length > 0 || roleMentions.length > 0) {
      const requested = [
        ...agentsToAdd.map((agent_id) => ({ action: 'assign_agent' as const, agent_id })),
        ...agentsToResume.map((agent_id) => ({ action: 'resume_agent' as const, agent_id })),
        ...roleMentions.map((mention) => ({
          action: 'assign_role' as const,
          role: mention.role!,
          to_agent_id: mention.agent_id,
        })),
      ]
      let plan: PlannedAgentUpdate
      try {
        plan = planAgentChanges(task, requested)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const [code] = message.split(': ', 1)
        const errorCode = {
          ConflictingAgentChange: ErrorCode.ConflictingAgentChange,
          RoleHandoffRequired: ErrorCode.RoleHandoffRequired,
          RoleTargetNotMember: ErrorCode.RoleTargetNotMember,
          InvalidRoleAssignment: ErrorCode.InvalidRoleAssignment,
          AgentPaused: ErrorCode.AgentPaused,
        }[code ?? '']
        throw new RpcError(errorCode ?? ErrorCode.InvalidParams, message)
      }
      if (plan.changes.length === 0)
        return {
          id: mainEventId,
          repo_id: task.repo_id,
          task_id: params.task_id,
          author_id: params.author_id ?? null,
          author_type: params.author_type,
          author_task_id: params.author_task_id ?? null,
          content: params.content,
          created_at: createdAt,
          ...(params.stage ? { old_stage: task.stage, new_stage: params.stage } : {}),
        }
      const agentsEvent: TaskEvent = {
        id: 0,
        task_id: params.task_id,
        type: 'agents_updated',
        author_id: params.author_id ?? null,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: createdAt,
        changes: plan.changes,
      }
      await handleTaskEvent(agentsEvent)

      if (agentsToAdd.length > 0) {
        await ensureAgentSessionsStarted(ctx.registry, db, params.task_id, agentsToAdd, {
          onPrepareErrors: writeSystemComment,
        })
      }

      // Boss 唤醒待命 agent：reopen 最近已关闭的 session（保留上下文）
      for (const agentId of agentsToResume) {
        const closedSessions = listSessions(db, { taskId: params.task_id, agentId }).filter(
          (s) => s.ended_at !== null && s.ended_reason !== 'abandoned',
        )
        const latest = closedSessions[0]
        if (latest) {
          try {
            await ensureSessionOpen(ctx.registry, latest.id)
          } catch (e) {
            console.error(
              `[comment] Failed to reopen session ${latest.id} for agent ${agentId}:`,
              e,
            )
          }
        } else {
          // 所有 session 都是 abandoned 或没有历史 → 创建新 session
          await ensureAgentSessionsStarted(ctx.registry, db, params.task_id, [agentId], {
            onPrepareErrors: writeSystemComment,
          })
        }
      }
    }
  }

  // ─── 处理任务引用：自动创建 tasks_linked 事件 ───
  if (mentionedTaskIds.length > 0) {
    // 查询当前任务的 relatedIds（DB 字段，不在 TaskRow 中）
    const taskRow = db
      .select({ relatedIds: tasks.relatedIds })
      .from(tasks)
      .where(eq(tasks.id, params.task_id))
      .get() as { relatedIds: string | null } | undefined
    const existingRelatedIds: string[] = taskRow?.relatedIds ? JSON.parse(taskRow.relatedIds) : []

    for (const relatedTaskId of mentionedTaskIds) {
      // 跳过自引用
      if (relatedTaskId === params.task_id) continue
      // 跳过不存在的任务
      const relatedTask = getTask(db, relatedTaskId)
      if (!relatedTask) continue
      // 跳过已关联的任务
      if (existingRelatedIds.includes(relatedTaskId)) continue

      const linkEvent: TaskEvent = {
        id: 0,
        task_id: params.task_id,
        type: 'tasks_linked',
        author_id: params.author_id ?? null,
        author_type: params.author_type,
        author_task_id: params.author_task_id ?? null,
        created_at: Date.now(),
        related_task_id: relatedTaskId,
      }
      await handleTaskEvent(linkEvent)
    }
  }

  // 返回 Comment 响应（id 来自主事件）
  return {
    id: mainEventId,
    repo_id: task.repo_id,
    task_id: params.task_id,
    author_id: params.author_id ?? null,
    author_type: params.author_type,
    author_task_id: params.author_task_id ?? null,
    content: params.content,
    created_at: createdAt,
    ...(params.stage ? { old_stage: task.stage, new_stage: params.stage } : {}),
  }
}

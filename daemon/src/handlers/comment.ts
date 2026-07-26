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
import { getAgent } from '../db/agents'
import type { DrizzleDb } from '../db/database'
import { getDatabase } from '../db/database'
import { tasks } from '../db/schema'
import { getStage } from '../db/stages'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { ErrorCode, RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import { CommentCreateParamsSchema, CommentListParamsSchema } from '../schemas/wire-inbound/comment'
import { CommentRowSchema } from '../schemas/wire-outbound/comments'
import { materializeCredentials } from '../services/credential-materializer'
import { ensureReferencedRepos } from '../services/referenced-repo-cloner'
import { type PlannedAgentUpdate, planAgentChanges } from '../services/task-agent-changes'
import { assertTaskStorageCanCreate } from '../services/task-storage-capacity'
import { filterExistingAgents } from '../utils/agent-validators'
import {
  extractAgentMentions,
  extractMentionedAgentIds,
  extractMentionedCredentialIds,
  extractMentionedRepoIds,
  extractMentionedTaskIds,
} from '../utils/markdown-mentions'
import { broadcastTaskEvent } from './broadcast'
import { reconcileTaskSessions } from './task-agents'
import { handleTaskEvent, handleTaskEventSync, listCommentEvents } from './task-event'
import { pushEventToActiveSessions } from './task-event-dualwrite'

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
    if (!getAgent(db, mention.agent_id)) {
      throw new RpcError('AgentNotFound', `Agent "${mention.agent_id}" 不存在`)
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

  // ─── 先用同一快照规划所有隐式成员变更 ───
  // 规划必须发生在 comment/stage event 写入前，角色或成员校验失败时不留下半条评论。
  const isStageSwitch = params.stage && task.stage !== params.stage
  const createdAt = Date.now()
  const requested = [] as Parameters<typeof planAgentChanges>[1]
  const addOrResume = (agentId: string, canResume: boolean) => {
    if (task.agent_ids.includes(agentId)) return
    if (task.paused_agent_ids.includes(agentId)) {
      if (canResume) requested.push({ action: 'resume_agent', agent_id: agentId })
    } else {
      requested.push({ action: 'assign_agent', agent_id: agentId })
    }
  }
  if (isStageSwitch && stageRow) {
    for (const agentId of filterExistingAgents(db, stageRow.mentioned_agent_ids, 'comment')) {
      addOrResume(agentId, true)
    }
  }
  for (const agentId of mentionedAgentIds) addOrResume(agentId, params.author_type === 'human')
  for (const mention of roleMentions) {
    requested.push({ action: 'assign_role', role: mention.role!, to_agent_id: mention.agent_id })
  }

  let plan: PlannedAgentUpdate | undefined
  if (requested.length > 0) {
    try {
      plan = planAgentChanges(task, requested)
    } catch (error) {
      throwAgentChangeError(error)
    }
  }

  const mainEvent: TaskEvent =
    isStageSwitch && stageRow
      ? {
          id: 0,
          task_id: params.task_id,
          type: 'stage_changed',
          author_id: params.author_id ?? null,
          author_type: params.author_type,
          author_task_id: params.author_task_id ?? null,
          created_at: createdAt,
          old_stage: task.stage,
          new_stage: params.stage ?? null,
          content: params.content,
        }
      : {
          id: 0,
          task_id: params.task_id,
          type: 'comment',
          author_id: params.author_id ?? null,
          author_type: params.author_type,
          author_task_id: params.author_task_id ?? null,
          created_at: createdAt,
          content: params.content,
        }

  let mainEventId: number
  if (plan && plan.changes.length > 0) {
    if (plan.changes.some((change) => change.action === 'assign_agent')) {
      await assertTaskStorageCanCreate(db, params.task_id)
    }
    const eventsToBroadcast = db.transaction((tx) => {
      const txa = tx as unknown as DrizzleDb
      const committedMain = handleTaskEventSync(mainEvent, txa, { skipSessionPush: true })
      const agentsEvent = handleTaskEventSync(
        {
          id: 0,
          task_id: params.task_id,
          type: 'agents_updated',
          author_id: params.author_id ?? null,
          author_type: params.author_type,
          author_task_id: params.author_task_id ?? null,
          created_at: createdAt + 1,
          changes: plan!.changes,
        },
        txa,
        { skipSessionPush: true },
      )
      return [committedMain, agentsEvent]
    })
    mainEventId = eventsToBroadcast[0].id
    for (const event of eventsToBroadcast) {
      pushEventToActiveSessions(db, event)
      broadcastTaskEvent(event)
    }
    await reconcileTaskSessions(ctx, params.task_id, plan.task.agent_ids)
  } else {
    mainEventId = (await handleTaskEvent(mainEvent)).id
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

function throwAgentChangeError(error: unknown): never {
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

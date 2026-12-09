import { z } from 'zod'
import { parseAttachmentRef } from './attachment-ref.js'
import { IdSchema, parse } from './business-shared.js'
import { extractAttachmentRefs } from './markdown-attachments.js'
import { assertMarkdownOrThrow } from './markdown-gate.js'
import { extractMentions } from './markdown-mentions.js'
import { normalizeRecurrenceRule } from './recurrence.js'
import { resolveRepoReadActor } from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { taskAgentChangeSchema } from './task-agent-changes.js'
import { taskStatePrincipal, taskUserSnapshot } from './task-collaboration.js'
import { finishTaskCreate } from './task-create-finalize.js'
import { createTaskInTransaction, type TaskCreatePlan } from './task-create-transaction.js'

export const taskCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({
      // repoId/title 在有 replaceTaskId 时可省略（取被替代的重复任务），否则必填；teamId 可省略（由库推导）。
      teamId: IdSchema.optional(),
      repoId: IdSchema.optional(),
      title: z.string().trim().min(1).optional(),
      // 用一个新任务替代这个未关闭的重复任务：新任务继承它的调度与协作配置。
      replaceTaskId: IdSchema.optional(),
      description: z.string().optional(),
      // 人类客户端把正文 @ 成员译成 assign_agent / assign_role；Agent 作者显式传。
      agentChanges: z.array(taskAgentChangeSchema).optional(),
      parentTaskId: z.number().int().positive().nullable().optional(),
      sourceEventId: IdSchema.optional(),
      isRecurring: z.boolean().optional(),
      recurrenceRule: z.string().nullable().optional(),
      dtstart: z.number().int().nullable().optional(),
      timezone: z.string().min(1).optional(),
      recurringAgentIds: z.array(IdSchema).optional(),
      // 外部对象键（幂等 + 来源）：不一定是 URL，原样存。
      externalSourceKey: z.string().min(1).optional(),
    }),
    raw,
  )
  // 外部来源键只用于"新建"：替代重复任务不是外部对象的新建，语义冲突直接拒绝。
  if (input.replaceTaskId !== undefined && input.externalSourceKey !== undefined)
    throw new RpcError('InvalidParams', '替代重复任务时不能传 externalSourceKey')
  // 替代只接受标题、描述和触发事件：团队、代码库、父任务、重复规则、时区、默认智能体、
  // 成员/职责都由被替代任务决定。显式传了却不生效比报错更难排查，一律拒绝。
  if (
    input.replaceTaskId !== undefined &&
    (input.teamId !== undefined ||
      input.repoId !== undefined ||
      input.parentTaskId !== undefined ||
      input.isRecurring !== undefined ||
      input.recurrenceRule !== undefined ||
      input.dtstart !== undefined ||
      input.timezone !== undefined ||
      input.recurringAgentIds !== undefined ||
      (input.agentChanges?.length ?? 0) > 0)
  )
    throw new RpcError(
      'InvalidParams',
      '替代重复任务时只能改标题和描述；团队、代码库、父任务、重复规则、时区、默认智能体、成员或职责都不要传',
    )
  const programTokenId = ctx.humanPrincipal?.programTokenId
  const externalSourceKey = input.externalSourceKey ?? null
  const author = await resolveRequestAuthor(ctx)
  const actor = await resolveRepoReadActor(ctx)
  const actorUserId = actor?.userId ?? null
  const at = Date.now()
  const description = input.description ?? ''
  // 发布口：Agent 新建任务时校验描述正文；附件正文在上传口校验。
  if (author.type === 'agent' && description.length > 0)
    await assertMarkdownOrThrow(description, '任务描述', ctx.requestId)
  const mentions = extractMentions(description)
  const attachmentRefs = [...extractAttachmentRefs(description)]
    .map((ref) => ({ ref, ...parseAttachmentRef(ref) }))
    .sort((a, b) => a.id - b.id)
  const attachmentIds = attachmentRefs.map((item) => item.id)
  const isRecurring = input.isRecurring ?? false
  const recurrenceRule = isRecurring
    ? input.recurrenceRule == null
      ? null
      : normalizeRecurrenceRule(input.recurrenceRule)
    : null
  const dtstart = isRecurring ? (input.dtstart ?? null) : null
  // 所有 create 都必须由调用方给出时区；replace 继承源任务，不读入参。
  const timezone = input.timezone
  const sourceEventId = input.sourceEventId ?? null

  const plan: TaskCreatePlan = {
    author,
    actor,
    actorUserId,
    at,
    mentions,
    attachmentRefs,
    attachmentIds,
    isRecurring,
    recurrenceRule,
    dtstart,
    timezone,
    sourceEventId,
    externalSourceKey,
    programTokenId,
    input,
  }
  const task = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
    const prepared = await createTaskInTransaction(tx, plan)
    if (!prepared.created) return prepared
    return finishTaskCreate(tx, changes, plan, prepared)
  })
  if (task.created) ctx.deps.coordinator.wakeTask(task.task.id)
  return {
    ...(await taskUserSnapshot(ctx.deps.db.orm, taskStatePrincipal(ctx), task.task)),
    created: task.created,
  }
}

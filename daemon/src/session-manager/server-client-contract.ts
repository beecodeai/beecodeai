import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'
import type { TaskEvent } from '../schemas/task-events'
import { WORKFLOW_ACTIONS, WORKFLOW_STAGE_VALUES } from '../services/task-workflow'
import { REPO_TYPES } from '../utils/repo-type'

const id = z.number().int().positive().safe()
const nullableId = id.nullable()
const timestamp = z.number().int().nonnegative()
const nullableTimestamp = timestamp.nullable()
const taskId = z.number().int().positive()
const uniqueIds = z.array(id).superRefine((values, ctx) => {
  if (new Set(values).size !== values.length)
    ctx.addIssue({ code: 'custom', message: 'duplicate ID' })
})
const uniqueTaskIds = z.array(taskId).superRefine((values, ctx) => {
  if (new Set(values).size !== values.length)
    ctx.addIssue({ code: 'custom', message: 'duplicate Task ID' })
})

export const cleanupCandidatesResponseSchema = z.object({
  cleanableTaskIds: z.array(taskId),
  // additive：老 Server 不投影会话库集合时缺省为空，这一轮不清会话，不影响任务根清理。
  cleanableSessionStoreTaskIds: z.array(taskId).optional(),
})

const sessionSchema = z.object({ id, taskId, agentId: id, computerId: id })
export const sessionBindingSchema = z.object({
  sessionId: id,
  taskId,
  agentId: id,
  computerId: id,
  /** 会话在服务端的创建时间（身份）；缺失 = 不知道，跳过身份比对。 */
  createdAt: z.number().int().positive().optional(),
  /** 任务当前事件水位；缺失 = 不知道，跳过游标超前校正。 */
  taskLastEventId: z.number().int().nonnegative().optional(),
})

const agentSchema = z.object({
  id,
  computerId: id,
  name: z.string().max(10_000),
  description: z.string().max(100_000),
  providerId: nullableId,
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
  builtinModel: z.string().max(1_000),
  modelId: z.string().max(1_000).nullable(),
  modelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
    .nullable(),
  reasoningEffort: z.string().max(100).nullable(),
  // additive：老 Server 不投影该字段，缺省即该 runtime 的默认模式（DSH=PTC，Pi=标准）。
  toolsMode: z.enum(['native', 'ptc', 'codemode']).nullable().optional(),
  // additive：老 Server 不投影该字段，缺省按 DSH 应用默认 60。
  contextCompactionPercent: z.number().int().min(0).max(100).nullable().optional(),
  order: z.number().int().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
})
const taskSchema = z.object({
  id: taskId,
  repoId: nullableId,
  teamId: id,
  teamName: z.string().max(1_000),
  // additive：老 Server 不投影时缺省，first prompt 不输出团队描述块。
  teamDescription: z.string().max(1_000_000).nullable().optional(),
  title: z.string().max(100_000),
  // 父任务关系：id 是既有字段，标题与子任务为 additive 投影。
  parentTaskId: nullableId.optional(),
  parentTitle: z.string().max(100_000).nullable().optional(),
  childTasks: z.array(z.object({ id: taskId, title: z.string().max(100_000) })).optional(),
  description: z.string().max(1_000_000),
  status: z.enum(['open', 'closed']),
  agentIds: uniqueIds,
  pausedAgentIds: uniqueIds,
  executorAgentId: nullableId,
  reviewerAgentId: nullableId,
  lastEventId: z.number().int().nonnegative().nullable(),
  relatedIds: uniqueTaskIds,
  createdAt: timestamp,
  updatedAt: timestamp,
  closedAt: nullableTimestamp,
  isRecurring: z.boolean(),
  recurrenceRule: z.string().nullable(),
  dtstart: nullableTimestamp,
  lastTriggeredAt: nullableTimestamp,
  recurringAgentIds: uniqueIds,
  nextRunAt: nullableTimestamp,
  workflowStage: z.enum(WORKFLOW_STAGE_VALUES),
  privilegedMode: z.boolean(),
  credentialIds: uniqueIds,
  referencedRepoIds: uniqueIds,
  autoFollowUpEnabled: z.boolean(),
  autoFollowUpLastActivityAt: nullableTimestamp,
})
const repoSchema = z.object({
  id,
  name: z.string().max(10_000),
  repoType: z.enum(REPO_TYPES),
  computerId: nullableId,
  gitUrl: z.string().nullable(),
  branch: z.string().nullable(),
  localPath: z.string().nullable(),
  description: z.string().nullable(),
  subdirectory: z.string().nullable(),
  allowInitScript: z.boolean(),
  initSh: z.string().nullable(),
  workdirCacheJson: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
})
export const credentialCatalogEntrySchema = z.object({
  credentialId: id,
  scope: z.enum(['team', 'personal', 'task']),
  source: z.enum(['auto', 'declared', 'personal', 'task-scoped']),
  name: z.string().max(10_000),
  description: z.string().max(1_000_000),
  instructions: z.string().max(1_000_000),
  envKeys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(128),
  files: z
    .array(z.string().refine(isSafeFileName, { message: 'unsafe credential file name' }))
    .max(32),
})
export const executionContextSchema = z.object({
  session: sessionSchema,
  agent: agentSchema,
  task: taskSchema,
  repo: repoSchema,
  referencedRepos: z.array(repoSchema),
  agentMemory: z.string().max(2_000_000),
  /** 本会话可用凭证的元数据目录（无 envText/文件正文）；缺省时按旧版预载行为回退。 */
  credentialCatalog: z.array(credentialCatalogEntrySchema).optional(),
  /** 设备 owner 的 git 提交身份；旧 Server 不下发时按未配置处理。 */
  gitUserName: z.string().min(1).max(200).optional(),
  gitUserEmail: z.string().min(1).max(320).optional(),
})

/**
 * 安全单段路径（无分隔符/控制符/格式控制符、非 . / ..、UTF-8 ≤255）。
 * Server 已 normalizeFileName，这里是 daemon 侧防御；schema 与 writeAtomic 共用同一 helper。
 */
export function isSafeFileName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    Buffer.byteLength(name, 'utf8') <= 255 &&
    !/[/\\]/.test(name) &&
    !/\p{Cc}/u.test(name) &&
    !/\p{Cf}/u.test(name)
  )
}
const credentialFileSchema = z
  .object({
    name: z.string().refine(isSafeFileName, { message: 'unsafe credential file name' }),
    contentEncoding: z.enum(['utf8', 'base64']),
    content: z.string(),
    sizeBytes: z
      .number()
      .int()
      .nonnegative()
      .max(100 * 1024),
  })
  .superRefine((file, ctx) => {
    let bytes: Buffer
    if (file.contentEncoding === 'utf8') bytes = Buffer.from(file.content, 'utf8')
    else {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content)) {
        ctx.addIssue({ code: 'custom', path: ['content'], message: 'invalid base64' })
        return
      }
      bytes = Buffer.from(file.content, 'base64')
    }
    if (bytes.length !== file.sizeBytes)
      ctx.addIssue({ code: 'custom', path: ['sizeBytes'], message: 'size mismatch' })
  })
export const credentialSchema = z
  .object({
    credentialId: id,
    name: z.string().max(10_000),
    instructions: z.string().max(1_000_000),
    envKeys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(128),
    envText: z.string().refine((value) => Buffer.byteLength(value, 'utf8') <= 100 * 1024),
    files: z.array(credentialFileSchema).max(32),
  })
  .superRefine((value, ctx) => {
    const names = value.files.map((file) => file.name)
    if (new Set(names).size !== names.length)
      ctx.addIssue({ code: 'custom', path: ['files'], message: 'duplicate file name' })
  })
export const providerSchema = z.object({
  providerId: id,
  apiKey: z
    .string()
    .min(1)
    .max(100 * 1024),
  baseUrl: z.url().refine((value) => {
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol)
    } catch {
      return false
    }
  }),
  modelId: z.string().max(1_000).nullable(),
  modelApi: z.enum([
    'anthropic.messages',
    'openai.chat',
    'openai.responses',
    'google.generative-ai',
  ]),
  reasoningEffort: z.string().max(100).nullable(),
})
export const reportAcknowledgementSchema = z.object({
  status: z.literal('acknowledged'),
  reportSeq: z.number().int().positive().safe(),
})
const taskEventBaseSchema = z.object({
  id: z.number().int().positive().safe(),
  taskId,
  authorId: nullableId,
  authorType: z.enum(['user', 'agent', 'programToken', 'system']),
  authorTaskId: taskId.nullable(),
  createdAt: timestamp,
  // 呈报判定：Server 读投影算，daemon 只读字段，不再自己写正则。
  briefing: z.boolean().optional(),
})
const identitySchema = z.object({ id, name: z.string().min(1).max(10_000) })
// title 是展示文本：Server 侧只保证非空，这里不设长度上限，避免超长标题让整页 catch-up 解析失败；
// 空串/异常值由 formatter 兜底为「未知任务」。
const taskIdentitySchema = z.object({ id, title: z.string() })
const pullRequestLinkSchema = z
  .object({
    href: z.string(),
    canonicalUrl: z.string(),
    platform: z.string(),
    host: z.string(),
    repositoryPath: z.string(),
    number: z.number().int().positive().safe(),
    state: z.enum(['open', 'closed', 'merged']).optional(),
    lastRefreshedAt: timestamp.optional(),
  })

  .superRefine((value, ctx) => {
    if ((value.state === undefined) !== (value.lastRefreshedAt === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'state and lastRefreshedAt must be present together',
      })
  })
const appliedAgentChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agentId: id }),
  z.object({
    action: z.literal('pause_agent'),
    agentId: id,
    fromStatus: z.literal('active'),
    toStatus: z.literal('paused'),
  }),
  z.object({
    action: z.literal('resume_agent'),
    agentId: id,
    fromStatus: z.literal('paused'),
    toStatus: z.literal('active'),
  }),
  z.object({
    action: z.literal('remove_agent'),
    agentId: id,
    fromStatus: z.enum(['active', 'paused']),
  }),
  z.object({
    action: z.literal('assign_role'),
    role: z.enum(['executor', 'reviewer']),
    fromAgentId: nullableId,
    toAgentId: nullableId,
  }),
])
type TaskEventCommon = z.infer<typeof taskEventBaseSchema>
function validateTaskEventAuthor(value: TaskEventCommon, ctx: z.RefinementCtx): void {
  if (value.authorType === 'agent') {
    if (value.authorId === null || value.authorTaskId === null)
      ctx.addIssue({ code: 'custom', message: 'agent author requires authorId and authorTaskId' })
    return
  }
  if (value.authorType === 'user') {
    if (value.authorTaskId !== null)
      ctx.addIssue({ code: 'custom', message: 'user author cannot identify an Agent Task' })
    return
  }
  if (value.authorType === 'programToken') {
    if (value.authorId === null || value.authorTaskId !== null)
      ctx.addIssue({
        code: 'custom',
        message: 'program token author requires authorId and no Agent Task',
      })
    return
  }
  if (value.authorId !== null || value.authorTaskId !== null)
    ctx.addIssue({
      code: 'custom',
      message: 'system author cannot identify an Agent',
    })
}

const knownTaskEventSchema = z
  .union([
    taskEventBaseSchema.extend({ type: z.literal('task_created'), content: z.string().optional() }),
    taskEventBaseSchema.extend({
      type: z.literal('agents_updated'),
      changes: z.array(appliedAgentChangeSchema),
    }),
    taskEventBaseSchema.extend({ type: z.literal('task_closed') }),
    taskEventBaseSchema.extend({ type: z.literal('task_reopened') }),
    taskEventBaseSchema.extend({
      type: z.literal('comment'),
      content: z.string(),
      agentChanges: z.array(appliedAgentChangeSchema).optional(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
      // 卡正文评论：proposal / acceptance / reviewer reject。
      workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
      oldStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      newStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      reactionToEventId: id.optional(),
    }),
    taskEventBaseSchema.extend({
      type: z.literal('auto_follow_up'),
      content: z.string(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    }),
    taskEventBaseSchema.extend({
      type: z.literal('pull_request_merged'),
      content: z.string(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    }),
    taskEventBaseSchema.extend({ type: z.literal('tasks_linked'), relatedTaskId: taskId }),
    taskEventBaseSchema.extend({
      type: z.literal('workflow_action'),
      // 旧模型事件读取时动作置空（按汇报卡展示）。
      workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
      oldStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      newStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      content: z.string(),
      agentChanges: z.array(appliedAgentChangeSchema).optional(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    }),
    taskEventBaseSchema.extend({
      type: z.literal('child_event'),
      relatedTaskId: taskId,
      workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
      oldStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      newStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      content: z.string(),
    }),
    taskEventBaseSchema.extend({
      type: z.literal('reaction'),
      content: z.string(),
      reactionToEventId: id,
      // accept 是压在被审评论上的轻信号。
      workflowAction: z.enum(WORKFLOW_ACTIONS).optional(),
      oldStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
      newStage: z.enum(WORKFLOW_STAGE_VALUES).optional(),
    }),
    taskEventBaseSchema.extend({
      type: z.literal('task_triggered'),
      content: z.string().optional(),
      agentChanges: z.array(appliedAgentChangeSchema).optional(),
    }),
  ])
  .superRefine(validateTaskEventAuthor)

/**
 * 宽进严出：已知类型优先走上面的严格 schema；任何 known schema 解析不了的事件
 * （未来新增的类型、字段值，或多/少字段）都落到这里兜底——只要求 base 字段与 author 一致，
 * 其余字段 passthrough、content 原样保留。Server 先升级时旧 daemon 不会整页 catch-up 失败；
 * formatter 用 <unknown-event> 明示「这条没按已知类型解析」，不冒充已知类型。
 * content 只接受 unknown：未知类型的正文形态不可预知，不能因为它不是字符串就让整页失败；
 * formatter 只在 content 是字符串时渲染。
 */
const fallbackTaskEventSchema = taskEventBaseSchema
  .extend({ type: z.string().min(1), content: z.unknown().optional() })
  .passthrough()
  .superRefine(validateTaskEventAuthor)

const taskEventSchema = z.union([
  knownTaskEventSchema,
  fallbackTaskEventSchema,
]) as unknown as z.ZodType<TaskEvent>
export const catchUpPageSchema = z.object({
  /**
   * 任务当前水位：游标大于它说明服务端数据回退，接入器据此把游标下调（只降不升）。
   * 缺失 = 不知道（旧/异常 Server），按「不知道就不动」处理，绝不默认成 0（那会整段重放）。
   */
  watermark: z.number().int().nonnegative().optional(),
  agentIds: z.array(id),
  agentIdentities: z.array(identitySchema).optional().default([]),
  // 新字段对旧 Server 可选：Server 先升级，daemon 缺席时按空处理
  userIdentities: z.array(identitySchema).optional(),
  programTokenIdentities: z.array(identitySchema).optional(),
  // 本批事件引用到的任务标题；缺席时投递侧退化为「未知任务」，链接仍带 id
  taskIdentities: z.array(taskIdentitySchema).optional(),
  /** 大文件元数据（任务 45208）：ref → 落盘绝对路径；只含本会话任务、本机电脑、未关闭的行。 */
  workfiles: z
    .array(z.object({ ref: z.string().min(1), canonicalPath: z.string().min(1) }))
    .optional(),
  ownerUserId: nullableId.optional(),
  createdByUserId: nullableId.optional(),
  items: z.array(taskEventSchema),
  readThroughEventId: z.number().int().nonnegative().safe(),
  hasMore: z.boolean(),
})

// ─── 收口检查（daemon/task/briefingDue，task 44295）─────────────────────
/**
 * 呈报状态：missing 本轮没呈报；reviewing 待审；rework 被退回或之后评论 ≥3；
 * settled 已收口（已审且评论 <3，或任务已关闭/已完成）。
 */
export const BRIEFING_DUE_STATES = ['missing', 'reviewing', 'rework', 'settled'] as const
export const briefingDueResponseSchema = z.object({
  due: z.boolean(),
  state: z.enum(BRIEFING_DUE_STATES),
  /** 该发哪种提醒：责任人自己去做（report / review），其他会话去提醒责任人（ask-*）。 */
  reminder: z.enum(['report', 'review', 'ask-executor', 'ask-reviewer']).nullable(),
  briefingEventId: nullableId,
  humanEventId: z.number().int().nonnegative().safe(),
  commentsSinceBriefing: z.number().int().nonnegative().safe(),
})

export const errorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  data: z.unknown().optional(),
})
export const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i

export type BriefingDueResponse = z.infer<typeof briefingDueResponseSchema>
export type ExecutionContext = z.infer<typeof executionContextSchema>
export type SessionBinding = z.infer<typeof sessionBindingSchema>
export type CredentialMaterialization = z.infer<typeof credentialSchema>
export type ProviderMaterialization = z.infer<typeof providerSchema>
export type ReportAcknowledgement = z.infer<typeof reportAcknowledgementSchema>

// ─── 上下文重置（daemon/session/contextReset，task 43979）─────────────────
export const contextResetRequestSchema = z.object({
  sessionId: id,
  // 只用于 Server 侧重置记录，不参与决策；缺省记 null。
  compactionCount: z.number().int().nonnegative().optional(),
})
export const contextResetResponseSchema = z.object({
  status: z.enum(['reset', 'already_ended', 'not_applicable']),
  oldSessionId: id.optional(),
  newSessionId: id.optional(),
})
export type ContextResetRequest = z.infer<typeof contextResetRequestSchema>
export type ContextResetResponse = z.infer<typeof contextResetResponseSchema>

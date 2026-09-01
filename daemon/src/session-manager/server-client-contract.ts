import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'
import { WORKFLOW_ACTIONS, WORKFLOW_STAGES } from '../services/task-workflow'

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

const sessionSchema = z.object({ id, taskId, agentId: id, computerId: id })
export const sessionBindingSchema = z
  .object({ sessionId: id, taskId, agentId: id, computerId: id })
  .strict()
const agentSchema = z.object({
  id,
  computerId: id,
  memoryPoolId: nullableId,
  name: z.string().max(10_000),
  description: z.string().max(100_000),
  providerId: nullableId,
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
  builtinModel: z.string().max(1_000),
  order: z.number().int().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
})
const taskSchema = z.object({
  id: taskId,
  repoId: id,
  title: z.string().max(100_000),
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
  isPinned: z.boolean(),
  recurrenceRule: z.string().nullable(),
  dtstart: nullableTimestamp,
  lastTriggeredAt: nullableTimestamp,
  recurringAgentIds: uniqueIds,
  nextRunAt: nullableTimestamp,
  workflowStage: z.enum(WORKFLOW_STAGES),
  privilegedMode: z.boolean(),
  credentialIds: uniqueIds,
  referencedRepoIds: uniqueIds,
  autoFollowUpEnabled: z.boolean(),
  autoFollowUpLastActivityAt: nullableTimestamp,
})
const repoSchema = z.object({
  id,
  name: z.string().max(10_000),
  repoType: z.enum(['git', 'local_path', 'systemTest']),
  computerId: nullableId,
  gitUrl: z.string().nullable(),
  branch: z.string().nullable(),
  localPath: z.string().nullable(),
  description: z.string().nullable(),
  subdirectory: z.string().nullable(),
  allowInitScript: z.boolean(),
  initSh: z.string().nullable(),
  workdirCacheJson: z.string().nullable(),
  credentialIds: uniqueIds,
  createdAt: timestamp,
  updatedAt: timestamp,
})
const memorySchema = z.object({
  id: z.number().int().positive(),
  scope: z.enum(['agent', 'repo']),
  memoryPoolId: nullableId,
  repoId: nullableId,
  name: z.string().max(1_000_000).nullable(),
  content: z.string().max(1_000_000),
  maintainedBy: z.enum(['human', 'agent']),
  createdAt: timestamp,
  updatedAt: timestamp,
})
export const executionContextSchema = z.object({
  session: sessionSchema,
  agent: agentSchema,
  task: taskSchema,
  repo: repoSchema,
  referencedRepos: z.array(repoSchema),
  agentMemory: z.string().max(2_000_000),
  memories: z.array(memorySchema),
})

const safeFileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const credentialFileSchema = z
  .object({
    name: safeFileName,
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
const dangerousEnvKeys = new Set(['__proto__', 'prototype', 'constructor'])
const providerEnvSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      ctx.addIssue({ code: 'custom', message: 'environment must be an object' })
      return
    }
    const entries = Object.entries(value)
    if (entries.length > 128)
      ctx.addIssue({ code: 'custom', message: 'too many environment entries' })
    for (const [key, entryValue] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
        ctx.addIssue({ code: 'custom', path: [key], message: 'invalid environment key' })
      if (dangerousEnvKeys.has(key))
        ctx.addIssue({ code: 'custom', path: [key], message: 'dangerous environment key' })
      if (typeof entryValue !== 'string')
        ctx.addIssue({ code: 'custom', path: [key], message: 'environment value must be a string' })
      else if (Buffer.byteLength(entryValue, 'utf8') > 100 * 1024)
        ctx.addIssue({ code: 'custom', path: [key], message: 'environment value too large' })
    }
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 1024 * 1024)
      ctx.addIssue({ code: 'custom', message: 'environment payload too large' })
  })
  .transform((value) => value as Record<string, string>)
export const providerSchema = z.object({ providerId: id, env: providerEnvSchema })
export const reportAcknowledgementSchema = z.object({
  status: z.literal('acknowledged'),
  reportSeq: z.number().int().positive().safe(),
})
const taskEventBaseSchema = z.object({
  id: z.number().int().positive().safe(),
  taskId,
  authorId: nullableId,
  authorType: z.enum(['human', 'agent', 'system']),
  authorTaskId: taskId.nullable(),
  createdAt: timestamp,
})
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
const taskEventSchema = z
  .union([
    taskEventBaseSchema.extend({ type: z.literal('task_created') }),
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
      workflowAction: z.enum(WORKFLOW_ACTIONS),
      oldStage: z.enum(WORKFLOW_STAGES),
      newStage: z.enum(WORKFLOW_STAGES),
      content: z.string(),
      agentChanges: z.array(appliedAgentChangeSchema).optional(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    }),
    taskEventBaseSchema.extend({ type: z.literal('task_triggered') }),
  ])
  .superRefine((value, ctx) => {
    if (value.authorType === 'agent') {
      if (value.authorId === null || value.authorTaskId === null)
        ctx.addIssue({ code: 'custom', message: 'agent author requires authorId and authorTaskId' })
      return
    }
    if (value.authorId !== null || value.authorTaskId !== null)
      ctx.addIssue({
        code: 'custom',
        message: `${value.authorType} author cannot identify an Agent`,
      })
  })
export const catchUpPageSchema = z.object({
  agentIds: z.array(id),
  items: z.array(taskEventSchema),
  readThroughEventId: z.number().int().nonnegative().safe(),
  hasMore: z.boolean(),
})

export const errorSchema = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()
export const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i

export type ExecutionContext = z.infer<typeof executionContextSchema>
export type SessionBinding = z.infer<typeof sessionBindingSchema>
export type CredentialMaterialization = z.infer<typeof credentialSchema>
export type ProviderMaterialization = z.infer<typeof providerSchema>
export type ReportAcknowledgement = z.infer<typeof reportAcknowledgementSchema>

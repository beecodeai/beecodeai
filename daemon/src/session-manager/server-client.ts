import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'
import { WORKFLOW_ACTIONS, WORKFLOW_STAGES } from '../services/task-workflow'
import type { EnsureSessionRequest } from './session-manager'
import type { StatusAcknowledgement } from './status-notifier'

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0)
const nullableId = id.nullable()
const timestamp = z.number().int().nonnegative()
const nullableTimestamp = timestamp.nullable()
const uniqueIds = z.array(id).superRefine((values, ctx) => {
  if (new Set(values).size !== values.length)
    ctx.addIssue({ code: 'custom', message: 'duplicate ID' })
})

const sessionSchema = z.object({ id, taskId: id, agentId: id, computerId: id })
const agentSchema = z.object({
  id,
  computerId: id,
  displayName: z.string().max(10_000),
  description: z.string().max(100_000),
  providerId: nullableId,
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
  builtinModel: z.string().max(1_000),
  order: z.number().int().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
})
const taskSchema = z.object({
  id,
  num: z.number().int().nonnegative(),
  repoId: id,
  title: z.string().max(100_000),
  description: z.string().max(1_000_000),
  status: z.enum(['open', 'closed']),
  agentIds: uniqueIds,
  pausedAgentIds: uniqueIds,
  executorAgentId: nullableId,
  reviewerAgentId: nullableId,
  lastEventId: z.number().int().nonnegative().nullable(),
  relatedIds: uniqueIds,
  createdAt: timestamp,
  updatedAt: timestamp,
  closedAt: nullableTimestamp,
  isRecurring: z.boolean(),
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
  repoType: z.enum(['git', 'local_path']),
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
  agentId: id,
  content: z.string().max(1_000_000),
  maintainedBy: z.enum(['human', 'agent']),
  createdAt: timestamp,
  updatedAt: timestamp,
})
const executionContextSchema = z.object({
  session: sessionSchema,
  agent: agentSchema,
  task: taskSchema,
  repo: repoSchema,
  referencedRepos: z.array(repoSchema),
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
const credentialSchema = z
  .object({
    credentialId: id,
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
const providerSchema = z.object({ providerId: id, env: providerEnvSchema })
const acknowledgementSchema = z.object({
  status: z.literal('acknowledged'),
  sessionId: id,
  observedStatus: z.enum(['not_running', 'preparing', 'idle', 'turn_running', 'ended', 'failed']),
})
const taskEventBaseSchema = z.object({
  id: z.number().int().positive().safe(),
  taskId: id,
  authorId: nullableId,
  authorType: z.enum(['human', 'agent', 'system']),
  authorTaskId: nullableId,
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
  .strict()
  .superRefine((value, ctx) => {
    if ((value.state === undefined) !== (value.lastRefreshedAt === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'state and lastRefreshedAt must be present together',
      })
  })
const appliedAgentChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agentId: id }).strict(),
  z
    .object({
      action: z.literal('pause_agent'),
      agentId: id,
      fromStatus: z.literal('active'),
      toStatus: z.literal('paused'),
    })
    .strict(),
  z
    .object({
      action: z.literal('resume_agent'),
      agentId: id,
      fromStatus: z.literal('paused'),
      toStatus: z.literal('active'),
    })
    .strict(),
  z
    .object({
      action: z.literal('remove_agent'),
      agentId: id,
      fromStatus: z.enum(['active', 'paused']),
    })
    .strict(),
  z
    .object({
      action: z.literal('assign_role'),
      role: z.enum(['executor', 'reviewer']),
      fromAgentId: nullableId,
      toAgentId: nullableId,
    })
    .strict(),
])
const taskEventSchema = z.union([
  taskEventBaseSchema
    .extend({ type: z.literal('task_created'), title: z.string(), repoId: id })
    .strict(),
  z.union([
    taskEventBaseSchema
      .extend({ type: z.literal('agents_updated'), changes: z.array(appliedAgentChangeSchema) })
      .strict(),
    taskEventBaseSchema
      .extend({
        type: z.literal('agents_updated'),
        added: z.array(id),
        paused: z.array(id),
        removed: z.array(id),
      })
      .strict(),
  ]),
  taskEventBaseSchema.extend({ type: z.literal('task_closed') }).strict(),
  taskEventBaseSchema.extend({ type: z.literal('task_reopened') }).strict(),
  taskEventBaseSchema
    .extend({
      type: z.literal('comment'),
      content: z.string(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    })
    .strict(),
  taskEventBaseSchema.extend({ type: z.literal('tasks_linked'), relatedTaskId: id }).strict(),
  taskEventBaseSchema
    .extend({
      type: z.literal('stage_changed'),
      oldStage: z.string().nullable(),
      newStage: z.string().nullable(),
      content: z.string().optional(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
      addAgents: z.array(id).optional(),
    })
    .strict(),
  taskEventBaseSchema
    .extend({
      type: z.literal('workflow_action'),
      workflowAction: z.enum(WORKFLOW_ACTIONS),
      oldStage: z.enum(WORKFLOW_STAGES),
      newStage: z.enum(WORKFLOW_STAGES),
      content: z.string(),
      pullRequestLinks: z.array(pullRequestLinkSchema).optional(),
    })
    .strict(),
  taskEventBaseSchema.extend({ type: z.literal('task_triggered') }).strict(),
])
const catchUpPageSchema = z
  .object({
    items: z.array(taskEventSchema),
    readThroughEventId: z.number().int().nonnegative().safe(),
    hasMore: z.boolean(),
  })
  .strict()

const errorSchema = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i

export type ExecutionContext = z.infer<typeof executionContextSchema>
export type CredentialMaterialization = z.infer<typeof credentialSchema>
export type ProviderMaterialization = z.infer<typeof providerSchema>

export interface SessionServerClientOptions {
  serverUrl: string
  computerId: string
  timeoutMs?: number
  fetch?: typeof fetch
}

export class SessionServerClient {
  private readonly serverUrl: string
  private readonly computerId: string
  private readonly timeoutMs: number
  private readonly request: typeof fetch

  constructor(options: SessionServerClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/$/, '')
    this.computerId = options.computerId
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.request = options.fetch ?? fetch
  }

  async getExecutionContext(
    request: Pick<EnsureSessionRequest, 'sessionId'> &
      Partial<Pick<EnsureSessionRequest, 'taskId' | 'agentId'>>,
  ): Promise<ExecutionContext> {
    const raw = await this.post('/api/daemon/executionContext/get', request)
    const parsed = executionContextSchema.safeParse(raw)
    if (
      !parsed.success ||
      !this.validContextRelationship(parsed.success ? parsed.data : null, request)
    )
      throw new Error('Invalid execution context')
    return parsed.data
  }

  async materializeCredential(
    sessionId: string,
    credentialId: string,
  ): Promise<CredentialMaterialization> {
    const parsed = credentialSchema.safeParse(
      await this.post('/api/daemon/credential/materialize', {
        sessionId: sessionId,
        credentialId: credentialId,
      }),
    )
    if (!parsed.success || parsed.data.credentialId !== credentialId)
      throw new Error('Invalid credential materialization')
    return parsed.data
  }

  async materializeProvider(
    sessionId: string,
    providerId: string,
  ): Promise<ProviderMaterialization> {
    const parsed = providerSchema.safeParse(
      await this.post('/api/daemon/provider/materialize', {
        sessionId: sessionId,
        providerId: providerId,
      }),
    )
    if (!parsed.success || parsed.data.providerId !== providerId)
      throw new Error('Invalid provider materialization')
    return parsed.data
  }

  async catchUpTaskEvents(sessionId: string, afterEventId: number, limit: number) {
    if (
      !Number.isSafeInteger(afterEventId) ||
      afterEventId < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1_000
    )
      throw new Error('Invalid task event catch-up request')
    const parsed = catchUpPageSchema.safeParse(
      await this.post('/api/daemon/session/taskEventsCatchUp', {
        sessionId: sessionId,
        afterEventId: afterEventId,
        limit,
      }),
    )
    if (!parsed.success) throw new Error('Invalid task event catch-up response')
    return parsed.data
  }

  async downloadAttachment(sessionId: string, attachmentRef: string) {
    let response: Response
    try {
      response = await this.request(`${this.serverUrl}/api/daemon/attachment/download`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'content-type': 'application/json', 'x-request-id': crypto.randomUUID() },
        body: JSON.stringify({ sessionId: sessionId, attachmentRef: attachmentRef }),
      })
    } catch {
      throw new Error('Server request failed')
    }
    if (!response.ok) {
      const contentType = response.headers.get('content-type') ?? ''
      let raw: unknown
      try {
        raw = JSON.parse(await response.text())
      } catch {
        raw = undefined
      }
      const parsed = JSON_CONTENT_TYPE.test(contentType)
        ? errorSchema.safeParse(raw)
        : { success: false as const }
      if (!parsed.success) throw new Error('Malformed Server error')
      throw new Error(`Server request rejected: ${parsed.data.code}`)
    }

    const contentType = response.headers.get('content-type') ?? ''
    const contentLengthHeader = response.headers.get('content-length')
    const filename = response.headers.get('x-attachment-filename') ?? ''
    const mediaType = response.headers.get('x-attachment-media-type') ?? ''
    const canonicalContentLength = /^(?:0|[1-9][0-9]*)$/.test(contentLengthHeader ?? '')
    const contentLength = canonicalContentLength ? Number(contentLengthHeader) : Number.NaN
    if (
      contentType.toLowerCase() !== 'application/octet-stream' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(filename) ||
      !/^[-+.A-Za-z0-9]+\/[-+.A-Za-z0-9]+$/.test(mediaType) ||
      !contentLengthHeader ||
      !Number.isSafeInteger(contentLength) ||
      contentLength < 0 ||
      contentLength > 100 * 1024 * 1024
    )
      throw new Error('Invalid attachment download response')

    const chunks: Uint8Array[] = []
    let received = 0
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Invalid attachment download response')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > contentLength || received > 100 * 1024 * 1024) {
        await reader.cancel()
        throw new Error('Invalid attachment download response')
      }
      chunks.push(value)
    }
    if (received !== contentLength) throw new Error('Invalid attachment download response')
    return {
      bytes: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
      contentLength,
      filename,
      mediaType,
    }
  }

  async notifyStatusChanged(sessionId: string): Promise<StatusAcknowledgement> {
    const parsed = acknowledgementSchema.safeParse(
      await this.post('/api/daemon/session/statusChanged', {
        sessionId: sessionId,
      }),
    )
    if (!parsed.success || parsed.data.sessionId !== sessionId)
      throw new Error('Invalid status acknowledgement')
    return parsed.data
  }

  private validContextRelationship(
    context: ExecutionContext | null,
    request: Pick<EnsureSessionRequest, 'sessionId'> &
      Partial<Pick<EnsureSessionRequest, 'taskId' | 'agentId'>>,
  ): boolean {
    if (!context) return false
    if (context.session.id !== request.sessionId) return false
    if (request.taskId !== undefined && context.session.taskId !== request.taskId) return false
    if (request.agentId !== undefined && context.session.agentId !== request.agentId) return false
    if (
      context.session.computerId !== this.computerId ||
      context.agent.id !== context.session.agentId ||
      context.agent.computerId !== this.computerId
    )
      return false
    if (context.task.id !== context.session.taskId || context.task.repoId !== context.repo.id)
      return false
    if (context.memories.some((memory) => memory.agentId !== context.session.agentId)) return false
    if (context.referencedRepos.length !== context.task.referencedRepoIds.length) return false
    if (
      context.referencedRepos.some(
        (repo, index) => repo.id !== context.task.referencedRepoIds[index],
      )
    )
      return false
    const validRepoPlacement = (repo: typeof context.repo) =>
      repo.repoType === 'git'
        ? repo.computerId === null && repo.localPath === null
        : repo.computerId === this.computerId && Boolean(repo.localPath)
    return validRepoPlacement(context.repo) && context.referencedRepos.every(validRepoPlacement)
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    let response: Response
    try {
      response = await this.request(`${this.serverUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'content-type': 'application/json', 'x-request-id': crypto.randomUUID() },
        body: JSON.stringify(body),
      })
    } catch {
      throw new Error('Server request failed')
    }
    const contentType = response.headers.get('content-type') ?? ''
    let raw: unknown
    try {
      raw = JSON.parse(await response.text())
    } catch {
      raw = undefined
    }
    if (!response.ok) {
      const parsed = JSON_CONTENT_TYPE.test(contentType)
        ? errorSchema.safeParse(raw)
        : { success: false as const }
      if (!parsed.success) throw new Error('Malformed Server error')
      throw new Error(`Server request rejected: ${parsed.data.code}`)
    }
    if (!JSON_CONTENT_TYPE.test(contentType) || raw === undefined)
      throw new Error('Malformed Server success response')
    return raw
  }
}

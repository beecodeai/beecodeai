import { basename } from 'node:path'
import { z } from 'zod'
import { ErrorCode, type ErrorCodeValue, RpcError } from '../errors'
import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'
import { WORKFLOW_ACTIONS, WORKFLOW_STAGES } from '../services/task-workflow'
import { attachmentDownloadPath, attachmentRelativePath } from '../utils/attachment-ref.js'
import type { EnsureSessionRequest } from './session-manager'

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
const sessionBindingSchema = z
  .object({ sessionId: id, taskId, agentId: id, computerId: id })
  .strict()
const agentSchema = z.object({
  id,
  computerId: id,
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
  agentId: nullableId,
  repoId: nullableId,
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
const credentialSchema = z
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
const providerSchema = z.object({ providerId: id, env: providerEnvSchema })
const reportAcknowledgementSchema = z.object({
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
const catchUpPageSchema = z.object({
  agentIds: z.array(id),
  items: z.array(taskEventSchema),
  readThroughEventId: z.number().int().nonnegative().safe(),
  hasMore: z.boolean(),
})

const errorSchema = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i
const SERVER_ERROR_CODES = new Set<string>(Object.values(ErrorCode))

export class ServerRequestError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(`Server request rejected: ${code}`)
    this.name = 'ServerRequestError'
  }
}

function throwServerRejection(error: z.infer<typeof errorSchema>, status: number): never {
  if (SERVER_ERROR_CODES.has(error.code)) {
    throw new RpcError(error.code as ErrorCodeValue, `Server request rejected: ${error.code}`)
  }
  throw new ServerRequestError(error.code, status)
}

export type ExecutionContext = z.infer<typeof executionContextSchema>
export type SessionBinding = z.infer<typeof sessionBindingSchema>
export type CredentialMaterialization = z.infer<typeof credentialSchema>
export type ProviderMaterialization = z.infer<typeof providerSchema>

export interface SessionServerClientOptions {
  serverUrl: string
  computerId: number
  timeoutMs?: number
  fetch?: typeof fetch
}

export class SessionServerClient {
  private readonly serverUrl: string
  private readonly computerId: number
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

  async getSessionBinding(sessionId: number): Promise<SessionBinding> {
    const parsed = sessionBindingSchema.safeParse(
      await this.post('/api/daemon/session/binding/get', { sessionId }),
    )
    if (
      !parsed.success ||
      parsed.data.sessionId !== sessionId ||
      parsed.data.computerId !== this.computerId
    )
      throw new Error('Invalid Session binding')
    return parsed.data
  }

  async materializeCredential(
    sessionId: number,
    credentialId: number,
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
    sessionId: number,
    providerId: number,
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

  async catchUpTaskEvents(sessionId: number, afterEventId: number, limit: number) {
    if (
      !Number.isSafeInteger(afterEventId) ||
      afterEventId < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500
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

  async downloadAttachment(attachmentRef: string, signal: AbortSignal) {
    const relative = attachmentRelativePath(attachmentRef)
    let response: Response
    try {
      response = await this.request(`${this.serverUrl}${attachmentDownloadPath(attachmentRef)}`, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'x-request-id': crypto.randomUUID() },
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
      throwServerRejection(parsed.data, response.status)
    }

    if (!response.body) throw new Error('Attachment response body is missing')
    const rawContentLength = response.headers.get('content-length')
    const contentLength = rawContentLength === null ? undefined : Number(rawContentLength)
    return {
      body: response.body,
      contentLength,
      filename: basename(relative),
      mediaType: response.headers.get('content-type') || 'application/octet-stream',
    }
  }

  async heartbeat(
    instanceId: string,
    daemonUrl: string,
    reportSeq: number,
    sessions: Array<{
      sessionId: number
      lastStatus:
        | 'not_running'
        | 'preparing'
        | 'idle'
        | 'turn_running'
        | 'turn_error'
        | 'ended'
        | 'failed'
    }>,
  ): Promise<z.infer<typeof reportAcknowledgementSchema>> {
    const parsed = reportAcknowledgementSchema.safeParse(
      await this.post('/api/daemon/computer/heartbeat', {
        computerId: this.computerId,
        instanceId,
        daemonUrl,
        reportSeq,
        sessions,
      }),
    )
    if (!parsed.success || parsed.data.reportSeq !== reportSeq)
      throw new Error('Invalid status report acknowledgement')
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
    if (
      context.memories.some((memory) =>
        memory.scope === 'agent'
          ? memory.agentId !== context.session.agentId || memory.repoId !== null
          : memory.repoId !== context.repo.id || memory.agentId !== null,
      )
    )
      return false
    if (context.referencedRepos.length !== context.task.referencedRepoIds.length) return false
    if (
      context.referencedRepos.some(
        (repo, index) => repo.id !== context.task.referencedRepoIds[index],
      )
    )
      return false
    const validRepoPlacement = (repo: typeof context.repo) => {
      if (repo.repoType === 'git') return repo.computerId === null && repo.localPath === null
      if (repo.repoType === 'local_path')
        return repo.computerId === this.computerId && Boolean(repo.localPath)
      return (
        repo.computerId === null &&
        repo.gitUrl === null &&
        repo.localPath === null &&
        repo.credentialIds.length === 0 &&
        repo.initSh === null
      )
    }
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
      throwServerRejection(parsed.data, response.status)
    }
    if (!JSON_CONTENT_TYPE.test(contentType) || raw === undefined)
      throw new Error('Malformed Server success response')
    return raw
  }
}

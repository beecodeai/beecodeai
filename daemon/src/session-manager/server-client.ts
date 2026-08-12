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

const sessionSchema = z.object({ id, task_id: id, agent_id: id, computer_id: id }).strict()
const agentSchema = z
  .object({
    id,
    computer_id: id,
    display_name: z.string().max(10_000),
    description: z.string().max(100_000),
    provider_id: id,
    runtime_type: z.enum(MANAGED_RUNTIME_TYPES),
    builtin_model: z.string().max(1_000),
    message_delivery_script: z.string().max(100_000).nullable(),
    order: z.number().int().nullable(),
    created_at: timestamp,
    updated_at: timestamp,
  })
  .strict()
const taskSchema = z
  .object({
    id,
    num: z.number().int().nonnegative(),
    repo_id: id,
    title: z.string().max(100_000),
    description: z.string().max(1_000_000),
    status: z.enum(['open', 'closed']),
    agent_ids: uniqueIds,
    paused_agent_ids: uniqueIds,
    executor_agent_id: nullableId,
    reviewer_agent_id: nullableId,
    last_event_id: z.number().int().nonnegative().nullable(),
    related_ids: uniqueIds,
    created_at: timestamp,
    updated_at: timestamp,
    closed_at: nullableTimestamp,
    is_recurring: z.boolean(),
    recurrence_rule: z.string().nullable(),
    dtstart: nullableTimestamp,
    last_triggered_at: nullableTimestamp,
    recurring_agent_ids: uniqueIds,
    next_run_at: nullableTimestamp,
    workflow_stage: z.enum(WORKFLOW_STAGES),
    privileged_mode: z.boolean(),
    credential_ids: uniqueIds,
    referenced_repo_ids: uniqueIds,
    auto_follow_up_enabled: z.boolean(),
    auto_follow_up_last_activity_at: nullableTimestamp,
  })
  .strict()
const repoSchema = z
  .object({
    id,
    repo_type: z.enum(['git', 'local_path']),
    computer_id: nullableId,
    git_url: z.string().nullable(),
    branch: z.string().nullable(),
    local_path: z.string().nullable(),
    description: z.string().nullable(),
    subdirectory: z.string().nullable(),
    allow_init_script: z.boolean(),
    init_sh: z.string().nullable(),
    workdir_cache_json: z.string().nullable(),
    credential_ids: uniqueIds,
    created_at: timestamp,
    updated_at: timestamp,
  })
  .strict()
const memorySchema = z
  .object({
    id: z.number().int().positive(),
    agent_id: id,
    content: z.string().max(1_000_000),
    maintained_by: z.enum(['human', 'agent']),
    created_at: timestamp,
    updated_at: timestamp,
  })
  .strict()
const executionContextSchema = z
  .object({
    session: sessionSchema,
    agent: agentSchema,
    task: taskSchema,
    repo: repoSchema,
    memories: z.array(memorySchema),
  })
  .strict()

const safeFileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
const credentialFileSchema = z
  .object({
    name: safeFileName,
    content_encoding: z.enum(['utf8', 'base64']),
    content: z.string(),
    size_bytes: z
      .number()
      .int()
      .nonnegative()
      .max(100 * 1024),
  })
  .strict()
  .superRefine((file, ctx) => {
    let bytes: Buffer
    if (file.content_encoding === 'utf8') bytes = Buffer.from(file.content, 'utf8')
    else {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content)) {
        ctx.addIssue({ code: 'custom', path: ['content'], message: 'invalid base64' })
        return
      }
      bytes = Buffer.from(file.content, 'base64')
    }
    if (bytes.length !== file.size_bytes)
      ctx.addIssue({ code: 'custom', path: ['size_bytes'], message: 'size mismatch' })
  })
const credentialSchema = z
  .object({
    credential_id: id,
    env_text: z.string().refine((value) => Buffer.byteLength(value, 'utf8') <= 100 * 1024),
    files: z.array(credentialFileSchema).max(32),
  })
  .strict()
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
const providerSchema = z.object({ provider_id: id, env: providerEnvSchema }).strict()
const acknowledgementSchema = z
  .object({
    status: z.literal('acknowledged'),
    session_id: id,
    observed_status: z.enum([
      'not_running',
      'preparing',
      'idle',
      'turn_running',
      'ended',
      'failed',
    ]),
  })
  .strict()
const taskEventBaseSchema = z.object({
  id: z.number().int().positive().safe(),
  task_id: id,
  author_id: nullableId,
  author_type: z.enum(['human', 'agent', 'system']),
  author_task_id: nullableId,
  created_at: timestamp,
})
const pullRequestLinkSchema = z
  .object({
    href: z.string(),
    canonical_url: z.string(),
    platform: z.string(),
    host: z.string(),
    repository_path: z.string(),
    number: z.number().int().positive().safe(),
    state: z.enum(['open', 'closed', 'merged']).optional(),
    last_refreshed_at: timestamp.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.state === undefined) !== (value.last_refreshed_at === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'state and last_refreshed_at must be present together',
      })
  })
const appliedAgentChangeSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('assign_agent'), agent_id: id }).strict(),
  z
    .object({
      action: z.literal('pause_agent'),
      agent_id: id,
      from_status: z.literal('active'),
      to_status: z.literal('paused'),
    })
    .strict(),
  z
    .object({
      action: z.literal('resume_agent'),
      agent_id: id,
      from_status: z.literal('paused'),
      to_status: z.literal('active'),
    })
    .strict(),
  z
    .object({
      action: z.literal('remove_agent'),
      agent_id: id,
      from_status: z.enum(['active', 'paused']),
    })
    .strict(),
  z
    .object({
      action: z.literal('assign_role'),
      role: z.enum(['executor', 'reviewer']),
      from_agent_id: nullableId,
      to_agent_id: nullableId,
    })
    .strict(),
])
const taskEventSchema = z.union([
  taskEventBaseSchema
    .extend({ type: z.literal('task_created'), title: z.string(), repo_id: id })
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
      pull_request_links: z.array(pullRequestLinkSchema).optional(),
    })
    .strict(),
  taskEventBaseSchema.extend({ type: z.literal('tasks_linked'), related_task_id: id }).strict(),
  taskEventBaseSchema
    .extend({
      type: z.literal('stage_changed'),
      old_stage: z.string().nullable(),
      new_stage: z.string().nullable(),
      content: z.string().optional(),
      pull_request_links: z.array(pullRequestLinkSchema).optional(),
      add_agents: z.array(id).optional(),
    })
    .strict(),
  taskEventBaseSchema
    .extend({
      type: z.literal('workflow_action'),
      workflow_action: z.enum(WORKFLOW_ACTIONS),
      old_stage: z.enum(WORKFLOW_STAGES),
      new_stage: z.enum(WORKFLOW_STAGES),
      content: z.string(),
      pull_request_links: z.array(pullRequestLinkSchema).optional(),
    })
    .strict(),
  taskEventBaseSchema.extend({ type: z.literal('task_triggered') }).strict(),
])
const catchUpPageSchema = z
  .object({
    events: z.array(taskEventSchema),
    read_through_event_id: z.number().int().nonnegative().safe(),
    has_more: z.boolean(),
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
    request: Pick<EnsureSessionRequest, 'session_id'> &
      Partial<Pick<EnsureSessionRequest, 'task_id' | 'agent_id'>>,
  ): Promise<ExecutionContext> {
    const raw = await this.post('/api/daemon/execution-context/get', {
      session_id: request.session_id,
    })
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
        session_id: sessionId,
        credential_id: credentialId,
      }),
    )
    if (!parsed.success || parsed.data.credential_id !== credentialId)
      throw new Error('Invalid credential materialization')
    return parsed.data
  }

  async materializeProvider(
    sessionId: string,
    providerId: string,
  ): Promise<ProviderMaterialization> {
    const parsed = providerSchema.safeParse(
      await this.post('/api/daemon/provider/materialize', {
        session_id: sessionId,
        provider_id: providerId,
      }),
    )
    if (!parsed.success || parsed.data.provider_id !== providerId)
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
      await this.post('/api/daemon/session/task-events-catch-up', {
        session_id: sessionId,
        after_event_id: afterEventId,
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
        body: JSON.stringify({ session_id: sessionId, attachment_ref: attachmentRef }),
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
      await this.post('/api/daemon/session/status-changed', {
        session_id: sessionId,
      }),
    )
    if (!parsed.success || parsed.data.session_id !== sessionId)
      throw new Error('Invalid status acknowledgement')
    return parsed.data
  }

  private validContextRelationship(
    context: ExecutionContext | null,
    request: Pick<EnsureSessionRequest, 'session_id'> &
      Partial<Pick<EnsureSessionRequest, 'task_id' | 'agent_id'>>,
  ): boolean {
    if (!context) return false
    if (context.session.id !== request.session_id) return false
    if (request.task_id !== undefined && context.session.task_id !== request.task_id) return false
    if (request.agent_id !== undefined && context.session.agent_id !== request.agent_id)
      return false
    if (
      context.session.computer_id !== this.computerId ||
      context.agent.id !== context.session.agent_id ||
      context.agent.computer_id !== this.computerId
    )
      return false
    if (context.task.id !== context.session.task_id || context.task.repo_id !== context.repo.id)
      return false
    if (context.memories.some((memory) => memory.agent_id !== context.session.agent_id))
      return false
    if (context.repo.repo_type === 'git')
      return context.repo.computer_id === null && context.repo.local_path === null
    return context.repo.computer_id === this.computerId && Boolean(context.repo.local_path)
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

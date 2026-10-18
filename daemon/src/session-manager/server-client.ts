import { basename } from 'node:path'
import { RpcError } from '../errors'
import { attachmentDownloadPath, attachmentRelativePath } from '../utils/attachment-ref.js'
import {
  type ContextResetRequest,
  type ContextResetResponse,
  type CredentialMaterialization,
  catchUpPageSchema,
  cleanupCandidatesResponseSchema,
  contextResetRequestSchema,
  contextResetResponseSchema,
  credentialSchema,
  type ExecutionContext,
  errorSchema,
  executionContextSchema,
  JSON_CONTENT_TYPE,
  type ProviderMaterialization,
  providerSchema,
  type ReportAcknowledgement,
  reportAcknowledgementSchema,
  type SessionBinding,
  sessionBindingSchema,
} from './server-client-contract'
import type { EnsureSessionRequest } from './session-manager'

export type {
  CredentialMaterialization,
  ExecutionContext,
  ProviderMaterialization,
} from './server-client-contract'

export class ServerRequestError extends RpcError {
  constructor(
    code: string,
    public readonly status: number,
    message = `Server request rejected: ${code}`,
    data?: unknown,
  ) {
    super(code, message, data)
    this.name = 'ServerRequestError'
  }
}

function throwServerRejection(
  error: { code: string; message: string; data?: unknown },
  status: number,
): never {
  throw new ServerRequestError(error.code, status, error.message, error.data)
}

export interface SessionServerClientOptions {
  serverUrl: string
  computerId: number
  computerToken: string
  timeoutMs?: number
  fetch?: typeof fetch
}

export class SessionServerClient {
  private readonly serverUrl: string
  private readonly computerId: number
  private readonly computerToken: string
  private readonly timeoutMs: number
  private readonly request: typeof fetch

  constructor(options: SessionServerClientOptions) {
    this.serverUrl = options.serverUrl.replace(/\/$/, '')
    this.computerId = options.computerId
    this.computerToken = options.computerToken
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.request = options.fetch ?? fetch
  }

  async getExecutionContext(
    request: Pick<EnsureSessionRequest, 'sessionId'> &
      Partial<Pick<EnsureSessionRequest, 'taskId' | 'agentId'>>,
  ): Promise<ExecutionContext> {
    const raw = await this.post('/api/daemon/executionContext/get', request)
    const parsed = executionContextSchema.safeParse(raw)
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')
      throw new Error(`Invalid execution context (${detail})`)
    }
    if (!this.validContextRelationship(parsed.data, request))
      throw new Error('Invalid execution context relationship')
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

  /**
   * 请求 Server 结束旧 Session 并强制新建（上下文重置）。幂等；
   * 业务失败通过 ServerRequestError.code 表达，由 caller 分类重试。
   */
  async contextReset(request: ContextResetRequest): Promise<ContextResetResponse> {
    const parsedRequest = contextResetRequestSchema.safeParse(request)
    if (!parsedRequest.success) throw new Error('Invalid context reset request')
    const parsed = contextResetResponseSchema.safeParse(
      await this.post('/api/daemon/session/contextReset', parsedRequest.data),
    )
    if (!parsed.success) throw new Error('Invalid context reset response')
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
        headers: {
          authorization: `Computer ${this.computerToken}`,
          'x-request-id': crypto.randomUUID(),
        },
      })
    } catch {
      throw new Error('Server request failed')
    }
    if (!response.ok) {
      let raw: unknown
      try {
        raw = JSON.parse(await response.text())
      } catch {
        raw = undefined
      }
      const parsed = errorSchema.safeParse(raw)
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

  async cleanupCandidates(taskIds: number[], signal?: AbortSignal): Promise<number[]> {
    const parsed = cleanupCandidatesResponseSchema.safeParse(
      await this.post('/api/daemon/task/cleanupCandidates', { taskIds }, signal),
    )
    if (!parsed.success) throw new Error('Invalid cleanup candidates response')
    return parsed.data.cleanableTaskIds
  }

  async heartbeat(
    instanceId: string,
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
  ): Promise<ReportAcknowledgement> {
    const parsed = reportAcknowledgementSchema.safeParse(
      await this.post('/api/daemon/computer/heartbeat', {
        computerId: this.computerId,
        instanceId,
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
    if (context.referencedRepos.length !== context.task.referencedRepoIds.length) return false
    if (
      context.referencedRepos.some(
        (repo, index) => repo.id !== context.task.referencedRepoIds[index],
      )
    )
      return false
    const validRepoPlacement = (repo: typeof context.repo) => {
      if (repo.repoType === 'git') return Boolean(repo.gitUrl) && repo.localPath === null
      if (repo.repoType === 'local_path')
        return (
          repo.computerId === this.computerId &&
          Boolean(repo.localPath) &&
          repo.gitUrl === null &&
          repo.subdirectory === null &&
          repo.allowInitScript === false &&
          repo.initSh === null &&
          repo.workdirCacheJson === null
        )
      if (repo.repoType === 'empty')
        return (
          repo.gitUrl === null &&
          repo.localPath === null &&
          repo.subdirectory === null &&
          repo.allowInitScript === false &&
          repo.initSh === null &&
          repo.workdirCacheJson === null
        )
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

  private async post(path: string, body: unknown, externalSignal?: AbortSignal): Promise<unknown> {
    let response: Response
    try {
      const timeout = AbortSignal.timeout(this.timeoutMs)
      response = await this.request(`${this.serverUrl}${path}`, {
        method: 'POST',
        redirect: 'manual',
        signal: externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout,
        headers: {
          authorization: `Computer ${this.computerToken}`,
          'content-type': 'application/json',
          'x-request-id': crypto.randomUUID(),
        },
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
      const parsedError = errorSchema.safeParse(raw)
      if (parsedError.success) throwServerRejection(parsedError.data, response.status)
      throw new Error('Malformed Server error')
    }
    if (!JSON_CONTENT_TYPE.test(contentType) || raw === undefined)
      throw new Error('Malformed Server success response')
    return raw
  }
}

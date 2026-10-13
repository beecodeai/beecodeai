import { parseSessionContext, SESSION_CONTEXT_ENV, type SessionContext } from '../session-context'
import type { AttachmentFetchResponse } from './runtime-services'

export interface CliWriter {
  write(value: string): void
}

export interface CliInvocation {
  argv: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  cwd?: string
  platform?: NodeJS.Platform
  uid?: number
  /** 显式端口；省略时由 OS 在 bind 时分配随机可用端口。 */
  runDaemon?: (port?: string) => Promise<void>
  fetch?: typeof fetch
  attachmentFetch?: (url: string, init?: RequestInit) => Promise<AttachmentFetchResponse>
  signal?: AbortSignal
  stdout?: CliWriter
  stderr?: CliWriter
}

export interface CliRequestRecord {
  url: string
  method: string
}

export interface CliRunResult {
  exitCode: number
  stdout: string
  stderr: string
  requests: readonly CliRequestRecord[]
}

class EndpointApiError extends Error {
  readonly code: string
  readonly status: number
  readonly data?: unknown

  constructor(options: { code: string; message: string; status: number; data?: unknown }) {
    super(options.message)
    this.name = 'EndpointApiError'
    this.code = options.code
    this.status = options.status
    this.data = options.data
  }
}

export class CliRuntime {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  readonly platform: NodeJS.Platform
  readonly uid: number
  readonly json: boolean
  readonly stdout: CliWriter
  readonly stderr: CliWriter
  readonly requests: CliRequestRecord[] = []
  private context: SessionContext | null | undefined
  private code = 0

  constructor(invocation: CliInvocation) {
    this.argv = invocation.argv
    this.env = invocation.env
    this.cwd = invocation.cwd ?? ''
    this.platform = invocation.platform ?? process.platform
    this.uid = invocation.uid ?? process.getuid?.() ?? 0
    this.runDaemonImpl = invocation.runDaemon
    this.json = invocation.argv.includes('--json')
    this.stdout = invocation.stdout ?? { write: () => undefined }
    this.stderr = invocation.stderr ?? { write: () => undefined }
    this.fetchImpl = invocation.fetch ?? globalThis.fetch
    // 方法版 fetch 依赖 this（记录 requests）；作为值传给子服务会丢 this，这里绑定一次。
    this.fetch = this.fetch.bind(this)
    this.attachmentFetchImpl = invocation.attachmentFetch
    this.signal = invocation.signal
  }

  private readonly fetchImpl: typeof fetch
  private readonly attachmentFetchImpl?: CliInvocation['attachmentFetch']
  private readonly signal?: AbortSignal
  private readonly runDaemonImpl?: (port?: string) => Promise<void>

  result(stdout: string, stderr: string): CliRunResult {
    return { exitCode: this.code, stdout, stderr, requests: this.requests }
  }

  fail(): void {
    this.code = 1
  }

  async runDaemon(port?: string): Promise<void> {
    if (!this.runDaemonImpl) throw new Error('当前 CLI invocation 不支持启动 daemon')
    await this.runDaemonImpl(port)
  }

  requireContext(): SessionContext {
    if (this.context === undefined) {
      const encoded = this.env[SESSION_CONTEXT_ENV]
      this.context = encoded === undefined ? null : parseSessionContext(encoded)
    }
    if (!this.context) throw new Error('缺少 session context，无法调用 Server')
    return this.context
  }

  requireAgentId(): number {
    const id = this.contextOrNull()?.agentId
    if (!id) throw new Error('无法确定 Agent 身份：缺少 session context')
    return id
  }

  requireTaskId(): number {
    const id = this.contextOrNull()?.taskId
    if (!id) throw new Error('无法确定 Task 上下文：缺少 session context')
    return id
  }

  requireSessionId(): number {
    const id = this.contextOrNull()?.sessionId
    if (!id) throw new Error('无法确定 Session 上下文：缺少 session context')
    return id
  }

  getAgentId(): number | null {
    return this.contextOrNull()?.agentId ?? null
  }

  getAuthorTaskId(): number | null {
    return this.contextOrNull()?.taskId ?? null
  }

  resolveServerBaseUrl(): string {
    const value = this.contextOrNull()?.serverUrl
    if (!value) throw new Error('缺少 session context serverUrl，无法路由请求')
    return value
  }

  resolveDaemonBaseUrl(): string {
    const value = this.contextOrNull()?.daemonUrl
    if (!value) throw new Error('缺少 session context daemonUrl，无法路由请求')
    return value
  }

  private contextOrNull(): SessionContext | null {
    if (this.context === undefined) {
      const encoded = this.env[SESSION_CONTEXT_ENV]
      this.context = encoded === undefined ? null : parseSessionContext(encoded)
    }
    return this.context
  }

  async serverApiCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.endpointApiCall(this.resolveServerBaseUrl(), method, params, true)
  }

  async daemonApiCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.endpointApiCall(this.resolveDaemonBaseUrl(), method, params, false)
  }

  async serverFetch(path: string, init?: RequestInit): Promise<Response> {
    const context = this.requireContext()
    const headers = new Headers(init?.headers)
    headers.set('authorization', `Computer ${context.computerToken}`)
    headers.set('x-beecodeai-caller-session-id', String(context.sessionId))
    return this.fetch(`${this.resolveServerBaseUrl()}${path}`, { ...init, headers })
  }

  async withServerBinaryFetch<T>(
    path: string,
    init: RequestInit | undefined,
    consume: (response: AttachmentFetchResponse) => Promise<T>,
  ): Promise<T> {
    const context = this.requireContext()
    const headers = new Headers(init?.headers)
    headers.set('authorization', `Computer ${context.computerToken}`)
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET')
      headers.set('x-beecodeai-caller-session-id', String(context.sessionId))
    const url = `${this.resolveServerBaseUrl()}${path}`
    const signals = [init?.signal, this.signal].filter(
      (signal): signal is AbortSignal => signal !== null && signal !== undefined,
    )
    const signal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals)
    const requestInit = { ...init, headers, signal }
    if (this.attachmentFetchImpl) {
      this.requests.push({ url, method: init?.method ?? 'GET' })
      return consume(await this.attachmentFetchImpl(url, requestInit))
    }
    return consume(await this.fetch(url, requestInit))
  }

  async fetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(url, init)
    this.requests.push({ url: request.url, method: request.method })
    return this.fetchImpl(request)
  }

  private async endpointApiCall(
    baseUrl: string,
    method: string,
    params: Record<string, unknown>,
    callerSession: boolean,
  ): Promise<unknown> {
    const context = this.requireContext()
    let response: Response
    try {
      response = await this.fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Computer ${context.computerToken}`,
          'Content-Type': 'application/json',
          ...(callerSession ? { 'X-BeeCodeAI-Caller-Session-Id': String(context.sessionId) } : {}),
        },
        body: JSON.stringify(params),
      })
    } catch {
      throw new EndpointApiError({
        code: 'EndpointUnreachable',
        message: `Endpoint request failed: ${method}`,
        status: 503,
      })
    }
    const data = await response.json().catch(() => undefined)
    if (!response.ok) {
      const error = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined
      if (
        typeof error?.code === 'string' &&
        error.code.length > 0 &&
        typeof error.message === 'string'
      ) {
        throw new EndpointApiError({
          code: error.code,
          message: error.message,
          status: response.status,
          data: error.data,
        })
      }
      throw new EndpointApiError({
        code: 'HttpError',
        message: `API call failed: ${response.status}`,
        status: response.status,
      })
    }
    if (data === undefined) {
      throw new EndpointApiError({
        code: 'InvalidEndpointResponse',
        message: `Endpoint returned invalid JSON: ${method}`,
        status: response.status,
      })
    }
    return data
  }

  write(value: string): void {
    this.stdout.write(`${value}\n`)
  }

  writeError(error: unknown): void {
    const detail = error as { message?: string; code?: string; status?: number; data?: unknown }
    if (this.json) {
      this.stderr.write(
        `${JSON.stringify(
          {
            code: detail.code ?? 'InternalError',
            message: detail.message ?? String(error),
            status: detail.status,
            data: detail.data,
          },
          null,
          2,
        )}\n`,
      )
    } else {
      const parts: string[] = []
      if (typeof detail.code === 'string' && detail.code) parts.push(`code=${detail.code}`)
      if (detail.data !== undefined) parts.push(`data=${JSON.stringify(detail.data)}`)
      const suffix = parts.length > 0 ? ` ${parts.join(' ')}` : ''
      // 安装器（NSIS 按系统 ANSI 解码）会设这个变量；普通终端/管道保持中文前缀。
      const prefix = process.env.BEECODEAI_ASCII_OUTPUT === '1' ? 'Error: ' : '错误: '
      this.stderr.write(
        `${prefix}${error instanceof Error ? error.message : String(error)}${suffix}\n`,
      )
    }
    this.fail()
  }
}

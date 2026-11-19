import { parseSessionContext, SESSION_CONTEXT_ENV, type SessionContext } from '../session-context'

/** 程序令牌模式：设了 token 就优先于 session context（Agent 用程序令牌调试程序是常见场景）。 */
export const PROGRAM_TOKEN_ENV = 'BEECODEAI_PROGRAM_TOKEN'
export const PROGRAM_SERVER_URL_ENV = 'BEECODEAI_SERVER_URL'

import { encodeOutput } from './formatter'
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

/** CLI 本地错误的稳定码；与 Server 词表同名同义者直接复用。 */
export const CliErrorCode = {
  InvalidParams: 'InvalidParams',
  CallerSessionMissing: 'CallerSessionMissing',
  CallerSessionMalformed: 'CallerSessionMalformed',
  OperationFailed: 'OperationFailed',
} as const

/** 绑定稳定 code 的 CLI 错误；writeError 按 code/message/status/data 归一化成唯一信封。 */
export function cliError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

export function invalidParams(message: string): Error {
  return cliError(CliErrorCode.InvalidParams, message)
}

export function operationFailed(message: string): Error {
  return cliError(CliErrorCode.OperationFailed, message)
}

/** 解析 session context；非法一律 CallerSessionMalformed（复用 Server 词）。 */
function parseContext(encoded: string): SessionContext {
  try {
    return parseSessionContext(encoded)
  } catch (error) {
    throw cliError(
      CliErrorCode.CallerSessionMalformed,
      error instanceof Error ? error.message : String(error),
    )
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
  private programToken: string | null | undefined
  private programServerUrl: string | null | undefined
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
    const context = this.contextOrNull()
    if (!context)
      throw cliError(CliErrorCode.CallerSessionMissing, '缺少 session context，无法调用 Server')
    return context
  }

  /** 程序模式不支持依赖本机会话/daemon 的命令：给明确错误，不抛 CallerSessionMissing。 */
  private assertSessionCommand(): void {
    if (this.programMode())
      throw cliError(
        'ProgramModeUnsupported',
        '程序令牌模式不支持该命令：它依赖本机 daemon 或会话上下文',
      )
  }

  requireAgentId(): number {
    this.assertSessionCommand()
    const id = this.contextOrNull()?.agentId
    if (!id)
      throw cliError(CliErrorCode.CallerSessionMissing, '无法确定 Agent 身份：缺少 session context')
    return id
  }

  requireTaskId(): number {
    this.assertSessionCommand()
    const id = this.contextOrNull()?.taskId
    if (!id)
      throw cliError(
        CliErrorCode.CallerSessionMissing,
        '无法确定 Task 上下文：缺少 session context',
      )
    return id
  }

  requireSessionId(): number {
    this.assertSessionCommand()
    const id = this.contextOrNull()?.sessionId
    if (!id)
      throw cliError(
        CliErrorCode.CallerSessionMissing,
        '无法确定 Session 上下文：缺少 session context',
      )
    return id
  }

  getAgentId(): number | null {
    return this.contextOrNull()?.agentId ?? null
  }

  getAuthorTaskId(): number | null {
    return this.contextOrNull()?.taskId ?? null
  }

  resolveServerBaseUrl(): string {
    if (this.programMode()) return this.programServerUrlValue()
    const value = this.contextOrNull()?.serverUrl
    if (!value)
      throw cliError(
        CliErrorCode.CallerSessionMissing,
        '缺少 session context serverUrl，无法路由请求',
      )
    return value
  }

  resolveDaemonBaseUrl(): string {
    const value = this.contextOrNull()?.daemonUrl
    if (!value)
      throw cliError(
        CliErrorCode.CallerSessionMissing,
        '缺少 session context daemonUrl，无法路由请求',
      )
    return value
  }

  private contextOrNull(): SessionContext | null {
    if (this.context === undefined) {
      const encoded = this.env[SESSION_CONTEXT_ENV]
      this.context = encoded === undefined ? null : parseContext(encoded)
    }
    return this.context
  }

  /** 程序令牌模式：显式 token 优先；同时有 session context 也不报错。 */
  programMode(): boolean {
    return this.programTokenValue() !== null
  }

  private programTokenValue(): string | null {
    if (this.programToken === undefined) {
      const raw = this.env[PROGRAM_TOKEN_ENV]?.trim()
      this.programToken = raw ? raw : null
    }
    return this.programToken
  }

  private programServerUrlValue(): string {
    if (this.programServerUrl === undefined) {
      const raw = this.env[PROGRAM_SERVER_URL_ENV]?.trim()
      this.programServerUrl = raw ? raw : null
    }
    if (!this.programServerUrl)
      throw cliError(CliErrorCode.InvalidParams, `程序模式缺少 ${PROGRAM_SERVER_URL_ENV}`)
    return this.programServerUrl
  }

  private programAuthorization(): string {
    return `Program ${this.programTokenValue() ?? ''}`
  }

  async serverApiCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.endpointApiCall(this.resolveServerBaseUrl(), method, params, true)
  }

  async daemonApiCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    // 程序模式没有本机 daemon：先给明确错误，走到 daemonUrl 解析只会报"缺 session context"。
    this.assertSessionCommand()
    return this.endpointApiCall(this.resolveDaemonBaseUrl(), method, params, false)
  }

  async serverFetch(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers)
    if (this.programMode()) {
      headers.set('authorization', this.programAuthorization())
      return this.fetch(`${this.resolveServerBaseUrl()}${path}`, { ...init, headers })
    }
    const context = this.requireContext()
    headers.set('authorization', `Computer ${context.computerToken}`)
    headers.set('x-beecodeai-caller-session-id', String(context.sessionId))
    return this.fetch(`${this.resolveServerBaseUrl()}${path}`, { ...init, headers })
  }

  async withServerBinaryFetch<T>(
    path: string,
    init: RequestInit | undefined,
    consume: (response: AttachmentFetchResponse) => Promise<T>,
  ): Promise<T> {
    const headers = new Headers(init?.headers)
    if (this.programMode()) headers.set('authorization', this.programAuthorization())
    else {
      const context = this.requireContext()
      headers.set('authorization', `Computer ${context.computerToken}`)
      if ((init?.method ?? 'GET').toUpperCase() !== 'GET')
        headers.set('x-beecodeai-caller-session-id', String(context.sessionId))
    }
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
    let headers: Record<string, string>
    if (this.programMode()) {
      if (!callerSession)
        throw cliError(
          'ProgramModeUnsupported',
          '程序令牌模式不支持该命令：它依赖本机 daemon 或会话上下文',
        )
      headers = {
        Authorization: this.programAuthorization(),
        'Content-Type': 'application/json',
      }
    } else {
      const context = this.requireContext()
      headers = {
        Authorization: `Computer ${context.computerToken}`,
        'Content-Type': 'application/json',
        ...(callerSession ? { 'X-BeeCodeAI-Caller-Session-Id': String(context.sessionId) } : {}),
      }
    }
    let response: Response
    try {
      response = await this.fetch(`${baseUrl}/api/${method}`, {
        method: 'POST',
        headers,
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
    const code = typeof detail.code === 'string' && detail.code ? detail.code : 'InternalError'
    const payload: Record<string, unknown> = {
      code,
      message: detail.message ?? String(error),
    }
    if (detail.status !== undefined) payload.status = detail.status
    if (detail.data !== undefined) payload.data = detail.data
    // 默认 TOON、--json 时 pretty JSON；一个错误只在这里安全化成唯一信封。
    this.stderr.write(`${this.json ? JSON.stringify(payload, null, 2) : encodeOutput(payload)}\n`)
    this.fail()
  }
}

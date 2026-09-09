/**
 * HttpClient — HTTP POST 客户端
 *
 * Wire protocol v4:
 * - JSON RPC: POST /api/{module}/{action}
 * - Attachment binary: GET /api/attachment/<date>/<uuid>.<ext>
 * - 请求体 = 参数对象（无信封）
 * - 成功: 200 + JSON body（无信封）
 * - 错误: 400 + {code, message, data?}（读取时兼容历史状态）
 * - X-Request-Id 头支持
 */

import { nanoid } from 'nanoid'
import { ErrorCode, isHumanSessionInvalidationCode, SdkError } from './errors.js'
import type { Logger } from './logger.js'

export interface HttpClientConfig {
  baseUrl: string
  logger: Logger
  timeoutMs?: number
  credentialProvider?: () => Promise<string | null>
  onHumanSessionInvalid?: (error: SdkError, credential: string) => void
}

export interface RequestAuthOptions {
  /** undefined uses the configured provider; null deliberately sends no Bearer. */
  token?: string | null
}

const DEFAULT_TIMEOUT_MS = 30_000

function generateRequestId(): string {
  return `app-${nanoid()}`
}

export class HttpClient {
  readonly #baseUrl: string
  readonly #logger: Logger
  readonly #timeoutMs: number
  readonly #credentialProvider: () => Promise<string | null>
  readonly #onHumanSessionInvalid?: (error: SdkError, credential: string) => void

  constructor(config: HttpClientConfig) {
    this.#baseUrl = config.baseUrl
    this.#logger = config.logger
    this.#timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#credentialProvider = config.credentialProvider ?? (async () => null)
    this.#onHumanSessionInvalid = config.onHumanSessionInvalid
  }

  resolveAccessPath(accessPath: string): string {
    if (!accessPath.startsWith('/api/attachment/') && !accessPath.startsWith('/api/workfile/')) {
      throw new SdkError('Invalid Server file access path', 0, 'InvalidFileAccessPath')
    }
    const resolved = new URL(accessPath, `${this.#baseUrl}/`)
    if (resolved.origin !== new URL(this.#baseUrl).origin) {
      throw new SdkError('Cross-origin file access path rejected', 0, 'InvalidFileAccessPath')
    }
    return resolved.toString()
  }

  resolveFileAccessPaths(paths: Record<string, string> | undefined): Record<string, string> {
    return Object.fromEntries(
      Object.entries(paths ?? {}).map(([ref, path]) => [ref, this.resolveAccessPath(path)]),
    )
  }

  async requestAbsolute(url: string, signal?: AbortSignal): Promise<Response> {
    const resolved = new URL(url)
    if (resolved.origin !== new URL(this.#baseUrl).origin) {
      throw new SdkError('Cross-origin file URL rejected', 0, 'InvalidFileAccessPath')
    }
    const response = await fetch(resolved, { method: 'GET', signal })
    if (!response.ok) {
      throw await this.#errorFromResponse(response)
    }
    return response
  }

  async #authHeaders(
    options?: RequestAuthOptions,
  ): Promise<{ headers: Record<string, string>; sessionCredential: string | null }> {
    const fromProvider = !(options && 'token' in options)
    const token = options && 'token' in options ? options.token : await this.#credentialProvider()
    return {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      sessionCredential: fromProvider ? (token ?? null) : null,
    }
  }

  #handleHumanSessionInvalid(error: SdkError, sessionCredential: string | null): void {
    if (sessionCredential && isHumanSessionInvalidationCode(error.code))
      this.#onHumanSessionInvalid?.(error, sessionCredential)
  }

  async #errorFromResponse(response: Response): Promise<SdkError> {
    const errorBody = await response.text()
    try {
      const parsed = JSON.parse(errorBody)
      return (
        this.#errorFromValue(parsed, response.status) ??
        new SdkError(errorBody || `HTTP ${response.status}`, response.status, 'HttpError')
      )
    } catch {
      return new SdkError(errorBody || `HTTP ${response.status}`, response.status, 'HttpError')
    }
  }

  #errorFromValue(value: unknown, status: number): SdkError | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const parsed = value as { code?: unknown; message?: unknown; data?: unknown }
    if (typeof parsed.code !== 'string' || typeof parsed.message !== 'string') return undefined
    return new SdkError(parsed.message, status, parsed.code, parsed.data)
  }

  async #jsonResponse<T>(response: Response, sessionCredential: string | null): Promise<T> {
    const text = await response.text()
    let value: unknown
    try {
      value = text === '' ? undefined : JSON.parse(text)
    } catch {
      if (!response.ok)
        throw new SdkError(text || `HTTP ${response.status}`, response.status, 'HttpError')
      throw new SdkError('Server returned invalid JSON', response.status, ErrorCode.ParseError)
    }
    const businessError = this.#errorFromValue(value, response.status)
    if (businessError) {
      this.#handleHumanSessionInvalid(businessError, sessionCredential)
      throw businessError
    }
    if (!response.ok)
      throw new SdkError(text || `HTTP ${response.status}`, response.status, 'HttpError')
    return value as T
  }

  url(method: string, query?: URLSearchParams): string {
    const suffix = query && query.size > 0 ? `?${query.toString()}` : ''
    return `${this.#baseUrl}/api/${method}${suffix}`
  }

  async request(
    method: string,
    query: URLSearchParams,
    signal?: AbortSignal,
    auth?: RequestAuthOptions,
  ): Promise<Response> {
    const authContext = await this.#authHeaders(auth)
    const response = await fetch(this.url(method, query), {
      method: 'GET',
      headers: { 'X-Request-Id': generateRequestId(), ...authContext.headers },
      signal,
    })
    if (!response.ok) {
      const error = await this.#errorFromResponse(response)
      this.#handleHumanSessionInvalid(error, authContext.sessionCredential)
      throw error
    }
    return response
  }

  async post<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
    auth?: RequestAuthOptions,
  ): Promise<T> {
    const url = `${this.#baseUrl}/api/${method}`
    const effectiveTimeout = timeoutMs ?? this.#timeoutMs
    const requestId = generateRequestId()

    this.#logger.debug(`HTTP POST ${method}`, { url, requestId })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), effectiveTimeout)

    try {
      const authContext = await this.#authHeaders(auth)
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Request-Id': requestId,
          ...authContext.headers,
        },
        body: JSON.stringify(params),
        signal: controller.signal,
      })

      clearTimeout(timer)

      if (response.status === 204) return undefined as T
      const data = await this.#jsonResponse<T>(response, authContext.sessionCredential)
      this.#logger.debug(`HTTP POST ${method} response`, {
        status: response.status,
      })
      return data
    } catch (err) {
      clearTimeout(timer)

      if (err instanceof SdkError) throw err

      if (err instanceof Error && err.name === 'AbortError') {
        throw new SdkError(`Request timeout: ${method} (${effectiveTimeout}ms)`, 408, 'Timeout')
      }

      throw new SdkError(err instanceof Error ? err.message : String(err), 0, 'NetworkError')
    }
  }

  /**
   * POST 请求发送 FormData（multipart/form-data）。
   * 不设 Content-Type（由浏览器自动生成 boundary），复用超时+SdkError。
   * @param method RPC 方法名，如 'upload'
   */
  async postForm<T = unknown>(
    method: string,
    formData: FormData,
    timeoutMs?: number,
    signal?: AbortSignal,
    auth?: RequestAuthOptions,
  ): Promise<T> {
    const url = `${this.#baseUrl}/api/${method}`
    const effectiveTimeout = timeoutMs ?? this.#timeoutMs
    const requestId = generateRequestId()

    this.#logger.debug(`HTTP POST form ${url}`, { requestId })

    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) controller.abort()
    const timer = setTimeout(() => controller.abort(), effectiveTimeout)

    try {
      const authContext = await this.#authHeaders(auth)
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'X-Request-Id': requestId, ...authContext.headers },
        body: formData,
        signal: controller.signal,
      })

      clearTimeout(timer)

      const data = await this.#jsonResponse<T>(response, authContext.sessionCredential)
      this.#logger.debug(`HTTP POST form ${url} response`, {
        status: response.status,
      })
      return data
    } catch (err) {
      clearTimeout(timer)

      if (err instanceof SdkError) throw err

      if (err instanceof Error && err.name === 'AbortError') {
        throw new SdkError(`Upload timeout: ${url} (${effectiveTimeout}ms)`, 408, 'Timeout')
      }

      throw new SdkError(err instanceof Error ? err.message : String(err), 0, 'NetworkError')
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  async postFormWithProgress<T = unknown>(
    method: string,
    formData: FormData,
    onProgress: (loaded: number, total: number) => void,
    signal?: AbortSignal,
    auth?: RequestAuthOptions,
  ): Promise<T> {
    const url = `${this.#baseUrl}/api/${method}`
    const requestId = generateRequestId()
    const authContext = await this.#authHeaders(auth)
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', url)
      xhr.timeout = 600_000
      xhr.setRequestHeader('X-Request-Id', requestId)
      for (const [name, value] of Object.entries(authContext.headers))
        xhr.setRequestHeader(name, value)
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total)
      }
      const abort = () => xhr.abort()
      signal?.addEventListener('abort', abort, { once: true })
      const cleanup = () => signal?.removeEventListener('abort', abort)
      xhr.onerror = () => {
        cleanup()
        reject(new SdkError('Upload network error', 0, 'NetworkError'))
      }
      xhr.onabort = () => {
        cleanup()
        reject(new SdkError('Upload cancelled', 0, 'Aborted'))
      }
      xhr.ontimeout = () => {
        cleanup()
        reject(new SdkError(`Upload timeout: ${url}`, 408, 'Timeout'))
      }
      xhr.onload = () => {
        cleanup()
        let body: unknown
        try {
          body = xhr.responseText ? JSON.parse(xhr.responseText) : undefined
        } catch {
          body = xhr.responseText
        }
        const businessError = this.#errorFromValue(body, xhr.status)
        if (businessError) {
          this.#handleHumanSessionInvalid(businessError, authContext.sessionCredential)
          reject(businessError)
          return
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          const sdkError = new SdkError(`HTTP ${xhr.status}`, xhr.status, 'HttpError')
          this.#handleHumanSessionInvalid(sdkError, authContext.sessionCredential)
          reject(sdkError)
          return
        }
        resolve(body as T)
      }
      if (signal?.aborted) {
        xhr.abort()
        return
      }
      xhr.send(formData)
    })
  }
}

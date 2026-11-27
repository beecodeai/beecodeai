/**
 * HttpClient — HTTP POST 客户端
 *
 * Wire protocol v4:
 * - JSON RPC: POST /api/{module}/{action}
 * - Attachment binary: GET /api/attachment/<id>.<ext>
 * - 请求体 = 参数对象（无信封）
 * - 成功: 200 + JSON body（无信封）
 * - 错误: 非 2xx + {code, message, data?}
 * - X-Request-Id 头支持
 */

import { ErrorCode, isHumanSessionInvalidationCode, SdkError } from './errors.js'
import type { Logger } from './logger.js'
import { generateRequestId } from './request-id.js'

export interface HttpClientConfig {
  baseUrl: string
  logger: Logger
  timeoutMs?: number
  credentialProvider?: () => Promise<string | null>
  onHumanSessionInvalid?: (error: SdkError, credential: string) => void
  onReadOnlyAccount?: (error: SdkError) => void
}

export interface RequestAuthOptions {
  /** undefined uses the configured provider; null deliberately sends no Bearer. */
  token?: string | null
}

const DEFAULT_TIMEOUT_MS = 30_000

export class HttpClient {
  readonly #baseUrl: string
  readonly #logger: Logger
  readonly #timeoutMs: number
  readonly #credentialProvider: () => Promise<string | null>
  readonly #onHumanSessionInvalid?: (error: SdkError, credential: string) => void
  readonly #onReadOnlyAccount?: (error: SdkError) => void

  constructor(config: HttpClientConfig) {
    this.#baseUrl = config.baseUrl
    this.#logger = config.logger
    this.#timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.#credentialProvider = config.credentialProvider ?? (async () => null)
    this.#onHumanSessionInvalid = config.onHumanSessionInvalid
    this.#onReadOnlyAccount = config.onReadOnlyAccount
  }

  resolveAccessPath(accessPath: string): string {
    if (!accessPath.startsWith('/api/attachment/') && !accessPath.startsWith('/api/workfile/')) {
      throw new SdkError('服务器文件访问路径无效', 0, 'InvalidFileAccessPath')
    }
    const resolved = new URL(accessPath, `${this.#baseUrl}/`)
    if (resolved.origin !== new URL(this.#baseUrl).origin) {
      throw new SdkError('跨源文件访问路径被拒绝', 0, 'InvalidFileAccessPath')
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
      const parsed = this.#errorFromValue(JSON.parse(errorBody), response.status)
      if (parsed) return parsed
    } catch (error) {
      console.error('[http] errorFromResponse invalid JSON', response.status, errorBody, error)
    }
    if (errorBody) console.error('[http] errorFromResponse', response.status, errorBody)
    return new SdkError('服务请求失败，请稍后重试', response.status, 'HttpError')
  }

  #errorFromValue(value: unknown, status: number): SdkError | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const parsed = value as { code?: unknown; message?: unknown; data?: unknown }
    if (typeof parsed.code !== 'string' || typeof parsed.message !== 'string') return undefined
    const error = new SdkError(parsed.message, status, parsed.code, parsed.data)
    // 只读账号的写操作被拒：所有错误解析（普通 POST、表单、XHR 上传、二进制）都经过这里，
    // 弹窗只在这一处触发，避免出现「服务端已拒绝但界面只提示上传失败」。
    if (error.code === ErrorCode.ReadOnlyAccount) this.#onReadOnlyAccount?.(error)
    return error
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

      if (!response.ok) {
        const error = await this.#errorFromResponse(response)
        this.#handleHumanSessionInvalid(error, authContext.sessionCredential)
        throw error
      }

      if (response.status === 204) return undefined as T

      const data = await response.json()
      this.#logger.debug(`HTTP POST ${method} response`, {
        status: response.status,
      })
      return data as T
    } catch (err) {
      clearTimeout(timer)

      if (err instanceof SdkError) throw err

      if (err instanceof Error && err.name === 'AbortError') {
        throw new SdkError('请求超时，请稍后重试', 408, 'Timeout')
      }

      console.error('[http] network error', method, err)
      throw new SdkError('网络连接失败，请检查网络后重试', 0, 'NetworkError')
    }
  }

  async postBinary(method: string, params: Record<string, unknown> = {}): Promise<Response> {
    const authContext = await this.#authHeaders()
    const response = await fetch(`${this.#baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': generateRequestId(),
        ...authContext.headers,
      },
      body: JSON.stringify(params),
    })
    if (!response.ok) {
      const error = await this.#errorFromResponse(response)
      this.#handleHumanSessionInvalid(error, authContext.sessionCredential)
      throw error
    }
    return response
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

      if (!response.ok) {
        const error = await this.#errorFromResponse(response)
        this.#handleHumanSessionInvalid(error, authContext.sessionCredential)
        throw error
      }

      const data = await response.json()
      this.#logger.debug(`HTTP POST form ${url} response`, {
        status: response.status,
      })
      return data as T
    } catch (err) {
      clearTimeout(timer)

      if (err instanceof SdkError) throw err

      if (err instanceof Error && err.name === 'AbortError') {
        throw new SdkError('上传超时，请稍后重试', 408, 'Timeout')
      }

      console.error('[http] upload network error', url, err)
      throw new SdkError('网络连接失败，请检查网络后重试', 0, 'NetworkError')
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
        if (xhr.status < 200 || xhr.status >= 300) {
          const sdkError =
            this.#errorFromValue(body, xhr.status) ??
            new SdkError(`HTTP ${xhr.status}`, xhr.status, 'HttpError')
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

  /**
   * POST 原始字节（application/octet-stream），用 XHR 以便读上传进度与单独设超时。
   *
   * 大文件分片用：body 是 Blob，服务端按 query 里的 offset 追加写入。
   * 非 2xx 的 JSON body 走和普通请求同一个 #errorFromValue，
   * 所以 409 的 UploadOffsetMismatch（含 data.receivedBytes）能原样拿到。
   */
  async postBytesWithProgress<T = unknown>(
    method: string,
    query: URLSearchParams,
    body: Blob,
    options?: {
      onProgress?: (loaded: number, total: number) => void
      signal?: AbortSignal
      timeoutMs?: number
      auth?: RequestAuthOptions
    },
  ): Promise<T> {
    const url = this.url(method, query)
    const requestId = generateRequestId()
    const authContext = await this.#authHeaders(options?.auth)
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', url)
      xhr.timeout = options?.timeoutMs ?? this.#timeoutMs
      xhr.setRequestHeader('X-Request-Id', requestId)
      xhr.setRequestHeader('Content-Type', 'application/octet-stream')
      for (const [name, value] of Object.entries(authContext.headers))
        xhr.setRequestHeader(name, value)
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) options?.onProgress?.(event.loaded, event.total)
      }
      const abort = () => xhr.abort()
      options?.signal?.addEventListener('abort', abort, { once: true })
      const cleanup = () => options?.signal?.removeEventListener('abort', abort)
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
        let responseBody: unknown
        try {
          responseBody = xhr.responseText ? JSON.parse(xhr.responseText) : undefined
        } catch {
          responseBody = xhr.responseText
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          const sdkError =
            this.#errorFromValue(responseBody, xhr.status) ??
            new SdkError(`HTTP ${xhr.status}`, xhr.status, 'HttpError')
          this.#handleHumanSessionInvalid(sdkError, authContext.sessionCredential)
          reject(sdkError)
          return
        }
        resolve(responseBody as T)
      }
      if (options?.signal?.aborted) {
        // UNSENT 状态下 xhr.abort() 不会触发 onabort，必须直接 reject，否则 Promise 永远挂着。
        cleanup()
        reject(new SdkError('Upload cancelled', 0, 'Aborted'))
        return
      }
      xhr.send(body)
    })
  }
}

/**
 * 公共云端 JSON POST：用于不需要 Bearer 的站点 API（如 client/start）。
 * 传输仍集中在 SDK transport，并统一超时与 Content-Type。
 */
export async function postPublicJson<T>(
  url: string,
  params: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': generateRequestId(),
      },
      body: JSON.stringify(params),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return (await response.json()) as T
  } finally {
    clearTimeout(timer)
  }
}

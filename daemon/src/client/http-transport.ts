/**
 * HttpClient — v4 协议 HTTP 客户端
 *
 * - post(method, params): URL 为 `${baseUrl}/api/${method}`，method 为 v4 两段式路径如 'agent/list'
 * - get(path): 直接 GET，用于 /api/status 健康检查
 * - 错误响应格式：{ code: string, message: string, data?: unknown } + 非 2xx 状态码
 * - HttpTransportError 中 code 字段为字符串
 * - 超时默认 30s，可通过 timeoutMs 参数覆盖
 */

import { errorMessage } from '../error-utils'
import type { Logger } from './logger'

// ─── 类型 ──────────────────────────────────────────────────────────────

export interface HttpClientConfig {
  baseUrl: string
  logger: Logger
  timeoutMs?: number
}

// ─── HttpClient ────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 30_000

export class HttpClient {
  private readonly baseUrl: string
  private readonly logger: Logger
  private readonly timeoutMs: number

  constructor(config: HttpClientConfig) {
    this.baseUrl = config.baseUrl
    this.logger = config.logger
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  /** POST /api/{method}，method 为 v4 两段式路径，如 'agent/list'。body 为 JSON */
  async post<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> {
    const url = `${this.baseUrl}/api/${method}`
    return this.jsonRequest<T>('POST', url, params, timeoutMs)
  }

  /** GET {path}，返回 JSON。仅用于 /api/status 健康检查 */
  async get<T = unknown>(path: string, timeoutMs?: number): Promise<T> {
    const url = `${this.baseUrl}${path}`
    return this.jsonRequest<T>('GET', url, undefined, timeoutMs)
  }

  // ─── 内部方法 ────────────────────────────────────────────────────────

  /** 发起请求并解析 JSON 响应 */
  private async jsonRequest<T>(
    method: string,
    url: string,
    body: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    const res = await this.rawRequest(method, url, body, timeoutMs)
    const text = await res.text()
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }

  /** 底层 fetch，处理超时和错误 */
  private async rawRequest(
    method: string,
    url: string,
    body: unknown,
    timeoutMs?: number,
  ): Promise<Response> {
    const effectiveTimeout = timeoutMs ?? this.timeoutMs
    this.logger.debug(`HTTP ${method} ${url}`, {})

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), effectiveTimeout)

    try {
      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Request-Id': `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      clearTimeout(timer)

      if (!response.ok) {
        const errorBody = await response.text()
        let code: string
        let message: string
        let data: unknown
        try {
          const parsed = JSON.parse(errorBody)
          code = String(parsed.code ?? 'HttpError')
          message = parsed.message ?? `HTTP ${response.status}`
          data = parsed.data
        } catch {
          code = 'HttpError'
          message = errorBody || `HTTP ${response.status}`
        }
        throw new HttpTransportError(message, response.status, code, data)
      }

      this.logger.debug(`HTTP ${method} response`, { status: response.status })
      return response
    } catch (err) {
      clearTimeout(timer)

      if (err instanceof HttpTransportError) throw err

      if (err instanceof Error && err.name === 'AbortError') {
        throw new HttpTransportError(
          `Request timeout: ${method} (${effectiveTimeout}ms)`,
          408,
          'Timeout',
        )
      }

      throw new HttpTransportError(errorMessage(err), 0, 'NetworkError')
    }
  }
}

// ─── 错误类型 ──────────────────────────────────────────────────────────

export class HttpTransportError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = 'HttpTransportError'
  }
}

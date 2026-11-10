import type { ContextResetOutcome } from '../session/context-reset'
import {
  SERVER_REQUEST_RETRY_DELAYS_MS,
  ServerRequestError,
  type SessionServerClient,
} from './server-client'

/**
 * 上下文重置请求的有界重试（task 43979 §5.5.5 / §5.7）。
 *
 * 延迟统一取 server-client 的共享策略（只重试 1 次、100ms），不再各自维护一套；
 * retryable 分类与耗尽抛 lastError 的语义不变。
 */
const RETRY_DELAYS_MS = SERVER_REQUEST_RETRY_DELAYS_MS

/** 可重试的稳定业务码（其余 4xx 终止码不重试）。 */
const RETRYABLE_CODES = new Set([
  'InternalError',
  'OutcomeUnknown',
  'DaemonTimeout',
  'ComputerOffline',
])

function isRetryable(error: unknown): boolean {
  if (error instanceof ServerRequestError) {
    if (error.status >= 500) return true
    return RETRYABLE_CODES.has(error.code)
  }
  // 请求/响应 schema 不合法是确定性错误，重试无意义。
  if (error instanceof Error && error.message.startsWith('Invalid context reset')) return false
  // 网络失败 / 超时（post 抛普通 Error）可重试。
  return true
}

function delay(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))
}

async function retryRpc<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await delay(RETRY_DELAYS_MS[attempt - 1])
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (!isRetryable(error)) throw error
    }
  }
  throw lastError
}

export interface ContextResetParams {
  sessionId: number
  /** 以下三项只用于 Server 侧重置记录，不参与决策；不可得时省略，日志记 null。 */
  compactionCount?: number
  contextWindow?: number | null
  reloadEstimate?: number | null
}

/**
 * 请求 Server 重置会话。成功返回 reset/already_ended/not_applicable；
 * 有界重试耗尽或不可重试错误返回 failed（driver 据此 markSessionFailed，不静默）。
 */
export async function requestContextReset(
  client: SessionServerClient,
  params: ContextResetParams,
): Promise<ContextResetOutcome> {
  try {
    const response = await retryRpc(() => client.contextReset(params))
    return { kind: response.status }
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}

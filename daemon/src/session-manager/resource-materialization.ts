import { RpcError } from '../errors'
import {
  SERVER_REQUEST_RETRY_DELAYS_MS,
  ServerRequestError,
  ServerRequestTimeoutError,
} from './server-client'

export type ResourceFailureReason =
  | 'not_found'
  | 'invalid_config'
  | 'network'
  | 'remote_transient'
  | 'local_write_failed'
  | 'validation_failed'
  | 'timeout'
  | 'too_large'
  | 'conflict'
  | 'unknown'

export class ResourceMaterializationError extends Error {
  constructor(
    public readonly reason: ResourceFailureReason,
    public readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(reason, options)
    this.name = 'ResourceMaterializationError'
  }
}

const NOT_FOUND_CODES = new Set(['ObjectNotFound', 'SessionNotFound'])

export function classifyServerResourceError(error: unknown): ResourceMaterializationError {
  if (error instanceof ResourceMaterializationError) return error
  // 超时单独归类：提示更准确，但仍按共享策略重试一次。
  if (error instanceof ServerRequestTimeoutError)
    return new ResourceMaterializationError('timeout', true)
  const code =
    error instanceof ServerRequestError || error instanceof RpcError ? error.code : undefined
  if (code && NOT_FOUND_CODES.has(code)) return new ResourceMaterializationError('not_found', false)
  if (code === 'PayloadTooLarge') return new ResourceMaterializationError('too_large', false)
  if (code === 'InvalidParams' || code === 'ComputerDeleted')
    return new ResourceMaterializationError('invalid_config', false)
  if (error instanceof ServerRequestError) {
    if (code === 'InternalError' || code === 'OutcomeUnknown' || code === 'SearchUnavailable')
      return new ResourceMaterializationError('remote_transient', true)
    return new ResourceMaterializationError('invalid_config', false)
  }
  if (error instanceof RpcError && error.code === 'InternalError')
    return new ResourceMaterializationError('remote_transient', true)
  if (error instanceof RpcError) return new ResourceMaterializationError('invalid_config', false)
  return new ResourceMaterializationError('network', true)
}

export type ResourceMaterializationResult<T> =
  | { status: 'ready'; value: T }
  | { status: 'failed'; reason: ResourceFailureReason }

interface ResourceMaterializationOptions {
  signal?: AbortSignal
  sleep?(delayMs: number): Promise<void>
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Resource materialization aborted', 'AbortError')
}

function wait(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, delayMs))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, delayMs)
    function done(): void {
      signal?.removeEventListener('abort', aborted)
      resolve()
    }
    function aborted(): void {
      clearTimeout(timer)
      reject(new DOMException('Resource materialization aborted', 'AbortError'))
    }
    signal.addEventListener('abort', aborted, { once: true })
  })
}

export async function materializeResource<T>(
  operation: () => Promise<T>,
  options: ResourceMaterializationOptions = {},
): Promise<ResourceMaterializationResult<T>> {
  const delays = SERVER_REQUEST_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    throwIfAborted(options.signal)
    try {
      return { status: 'ready', value: await operation() }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      const failure =
        error instanceof ResourceMaterializationError
          ? error
          : new ResourceMaterializationError('unknown', true)
      if (!failure.retryable || attempt === delays.length)
        return { status: 'failed', reason: failure.reason }
      await (options.sleep ?? ((delayMs) => wait(delayMs, options.signal)))(delays[attempt])
      throwIfAborted(options.signal)
    }
  }
}

const FAILURE_MESSAGES: Record<ResourceFailureReason, string> = {
  not_found: '不存在，可能已被移除',
  invalid_config: '配置无效',
  network: '网络暂时不可用',
  remote_transient: '服务器暂时不可用',
  local_write_failed: '本地写入失败',
  validation_failed: '下载内容校验失败',
  timeout: '响应超时',
  too_large: '超过 25 MiB 上限',
  conflict: '本地内容冲突',
  unknown: '暂时不可用',
}

export function resourceFailureMessage(reason: ResourceFailureReason): string {
  return FAILURE_MESSAGES[reason]
}

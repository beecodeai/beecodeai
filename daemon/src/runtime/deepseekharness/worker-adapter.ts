import { randomUUID } from 'node:crypto'
import { resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import {
  createDeepSeekHarnessConnection,
  type DeepSeekHarnessConnection,
} from './client-connection'
import { resolveDeepSeekHarnessProvider, resolveDeepSeekHarnessProviderId } from './config'
import { DeepSeekHarnessRuntimeSession } from './DeepSeekHarnessRuntimeSession'
import {
  DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS,
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessTimeout,
} from './process-cleanup'
import { DEEPSEEK_HARNESS_RPC_ERROR, DeepSeekHarnessRpcError } from './rpc'
import { resolveDeepSeekHarnessProduct } from './version'

export async function createDeepSeekHarnessWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<DeepSeekHarnessRuntimeSession> {
  if (!config.providerEnv) throw new Error('DeepSeek Harness Worker 配置缺少 providerEnv')
  if (!config.deepseekHarnessPatch) {
    throw new Error('DeepSeek Harness Worker 配置缺少 launch patch')
  }
  // Builtin mode (no modelApi): keep DSH's own LLM adapters and credentials.
  if (config.modelApi === 'google.generative-ai')
    throw new Error('DeepSeek Harness does not support the google.generative-ai protocol')
  const provider =
    config.modelApi === undefined
      ? undefined
      : resolveDeepSeekHarnessProvider(config.modelApi, config.providerEnv, config.originalBaseUrl)
  const product = await resolveDeepSeekHarnessProduct({}, resolveSessionStartupProduct)
  if (!product) {
    throw new Error('DeepSeek Harness 不可用：dsh 未安装或无法启动')
  }
  console.log(
    `[dsh] runtime=${product.kind} version=${product.version} session=${config.sessionId}`,
  )
  const connection = await createDeepSeekHarnessConnection({
    env: provider ? config.runtimeEnv : stripRuntimeProviderEnv(config.runtimeEnv),
    workdir: config.workdir,
    product,
    patchPath: config.deepseekHarnessPatch,
    ...(provider ? { apiKey: provider.apiKey } : {}),
    initialize: {
      ...(provider
        ? { provider: resolveDeepSeekHarnessProviderId(provider), model: provider.model }
        : {}),
      cwd: config.workdir,
    },
  })
  try {
    const runtimeSessionId = await createOrResumeSession(connection, config)
    return new DeepSeekHarnessRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId,
      client: connection.client,
      proc: connection.proc,
      ...(provider?.contextWindow === undefined ? {} : { contextWindow: provider.contextWindow }),
    })
  } catch (error) {
    try {
      await terminateDeepSeekHarnessProcess(connection.proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'DeepSeek Harness Worker startup failed and cleanup failed',
      )
    }
    throw error
  }
}

async function createOrResumeSession(
  connection: DeepSeekHarnessConnection,
  config: ResolvedWorkerConfig,
): Promise<string> {
  if (config.runtimeSessionId) {
    try {
      await withDeepSeekHarnessTimeout(
        connection.client.request('session/resume', { sessionId: config.runtimeSessionId }),
        'session/resume',
        DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS,
      )
    } catch (error) {
      const reason = classifyDeepSeekHarnessResumeFailure(error)
      if (reason) {
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          error instanceof Error ? error.message : String(error),
          error,
        )
      }
      throw error
    }
    return config.runtimeSessionId
  }
  const sessionId = randomUUID()
  await withDeepSeekHarnessTimeout(
    connection.client.request('session/create', { sessionId }),
    'session/create',
    DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS,
  )
  return sessionId
}

/**
 * Classify a resume failure by the plugin's stable JSON-RPC code, with a
 * message fallback for foreign/older plugin builds.
 */
export function classifyDeepSeekHarnessResumeFailure(
  error: unknown,
): RuntimeWorkerResumeInvalidReason | undefined {
  if (error instanceof DeepSeekHarnessRpcError) {
    if (error.code === DEEPSEEK_HARNESS_RPC_ERROR.RESUME_NOT_FOUND) return 'not_found'
    if (error.code === DEEPSEEK_HARNESS_RPC_ERROR.RESUME_CORRUPT) return 'corrupt'
    if (error.code === DEEPSEEK_HARNESS_RPC_ERROR.RESUME_INCOMPATIBLE) return 'incompatible'
  }
  if (!error || typeof error !== 'object') return undefined
  const record = error as { code?: unknown; message?: unknown; data?: unknown }
  const message = [record.message, record.data]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  if (
    message.includes('not found') ||
    message.includes('unknown session') ||
    // DSH 的 session/resume 对「persisted 不存在 / subagent / 有 parentSession」统一抛
    // invalidParams('session is not resumable: <id>')，语义是 not_found。
    message.includes('not resumable')
  ) {
    return 'not_found'
  }
  if (message.includes('corrupt') || message.includes('invalid log')) return 'corrupt'
  if (message.includes('incompatible') || message.includes('unsupported version')) {
    return 'incompatible'
  }
  return undefined
}

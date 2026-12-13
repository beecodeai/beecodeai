import { parseModelWithContextWindow } from '../../services/model-utils'
import { resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { createKimiConnection, type KimiConnection } from './client-connection'
import { KimiCodeRuntimeSession } from './KimiCodeRuntimeSession'
import { KIMI_STARTUP_TIMEOUT_MS, terminateKimiProcess, withKimiTimeout } from './process-cleanup'

export interface KimiWorkerStartConfig extends ResolvedWorkerConfig {
  providerEnv: Record<string, string>
}

/** Kimi 默认 max_tokens=262144，超过多数自配 Provider 的上限；与 goose 对齐取 65536。 */
const KIMI_MAX_OUTPUT_TOKENS = 65_536

function kimiModelEnv(modelRaw: string | undefined): {
  name: string
  contextSize?: number
} {
  const parsed = parseModelWithContextWindow(modelRaw)
  return {
    name: parsed?.clean ?? '',
    ...(parsed?.contextWindow === undefined ? {} : { contextSize: parsed.contextWindow }),
  }
}

function kimiBudgetEnv(
  env: Record<string, string>,
  model: ReturnType<typeof kimiModelEnv>,
): Record<string, string> {
  return {
    KIMI_MODEL_NAME: model.name,
    ...(model.contextSize === undefined
      ? {}
      : { KIMI_MODEL_MAX_CONTEXT_SIZE: String(model.contextSize) }),
    KIMI_MODEL_MAX_OUTPUT_SIZE: env.KIMI_MODEL_MAX_OUTPUT_SIZE ?? String(KIMI_MAX_OUTPUT_TOKENS),
  }
}

export async function createKimiWorkerSession(
  config: KimiWorkerStartConfig,
): Promise<KimiCodeRuntimeSession> {
  const product = await resolveSessionStartupProduct('kimi')
  if (!product) {
    throw new Error('Kimi Code is unavailable: kimi is not installed or could not be started')
  }
  const connection = await createKimiConnection(
    {
      ...stripRuntimeProviderEnv(config.runtimeEnv),
      ...mapKimiProviderEnv(config.providerEnv),
      // Kimi 没有百分比压缩阈值；只透传推理强度（内置模式同样生效）。
      ...(config.reasoningEffort ? { KIMI_MODEL_THINKING_EFFORT: config.reasoningEffort } : {}),
    },
    config.workdir,
    product.executable,
  )
  try {
    const session = await createOrResumeSession(connection, config)
    await withKimiTimeout(
      connection.conn.setSessionMode({ sessionId: session.nativeSessionId, modeId: 'yolo' }),
      'session/set_mode',
    )
    return new KimiCodeRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId: session.runtimeSessionId,
      extSessionId: session.nativeSessionId,
      conn: connection.conn,
      proc: connection.proc,
      onUpdate: connection.onUpdate,
      systemPrompt: config.systemPrompt,
    })
  } catch (error) {
    try {
      await terminateKimiProcess(connection.proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Kimi Worker startup failed and cleanup failed',
      )
    }
    throw error
  }
}

export function mapKimiProviderEnv(env: Record<string, string>): Record<string, string> {
  // Builtin mode: no product provider env; kimi reads its own config/login.
  if (Object.keys(env).length === 0) return {}
  if (env.ANTHROPIC_AUTH_TOKEN) {
    if (!env.ANTHROPIC_BASE_URL?.trim()) {
      throw new Error('Kimi Code: ANTHROPIC_BASE_URL is required in provider env')
    }
    const model = kimiModelEnv(env.ANTHROPIC_MODEL)
    return {
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
      KIMI_MODEL_BASE_URL: env.ANTHROPIC_BASE_URL,
      ...kimiBudgetEnv(env, model),
    }
  }
  if (env.OPENAI_API_KEY) {
    if (!env.OPENAI_BASE_URL?.trim()) {
      throw new Error('Kimi Code: OPENAI_BASE_URL is required in provider env')
    }
    const model = kimiModelEnv(env.OPENAI_MODEL)
    return {
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_API_KEY: env.OPENAI_API_KEY,
      KIMI_MODEL_BASE_URL: env.OPENAI_BASE_URL,
      ...kimiBudgetEnv(env, model),
    }
  }
  if (env.KIMI_API_KEY) {
    return {
      KIMI_MODEL_PROVIDER_TYPE: 'kimi',
      KIMI_MODEL_API_KEY: env.KIMI_API_KEY,
      KIMI_MODEL_BASE_URL: env.KIMI_BASE_URL ?? '',
      KIMI_MODEL_NAME: parseModelWithContextWindow(env.KIMI_MODEL)?.clean ?? 'kimi-for-coding',
    }
  }
  throw new Error(
    'Kimi Code: no API key found in provider env ' +
      '(need ANTHROPIC_AUTH_TOKEN, OPENAI_API_KEY, or KIMI_API_KEY)',
  )
}

async function createOrResumeSession(
  connection: KimiConnection,
  config: ResolvedWorkerConfig,
): Promise<{ nativeSessionId: string; runtimeSessionId: string }> {
  if (config.runtimeSessionId) {
    try {
      await withKimiTimeout(
        connection.conn.resumeSession({
          sessionId: config.runtimeSessionId,
          cwd: config.workdir,
          mcpServers: [],
        }),
        'session/resume',
        KIMI_STARTUP_TIMEOUT_MS,
      )
    } catch (error) {
      const reason = classifyKimiResumeFailure(error)
      if (reason) {
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          error instanceof Error ? error.message : String(error),
          error,
        )
      }
      throw error
    }
    return {
      nativeSessionId: config.runtimeSessionId,
      runtimeSessionId: config.runtimeSessionId,
    }
  }
  const session = await withKimiTimeout(
    connection.conn.newSession({ cwd: config.workdir, mcpServers: [] }),
    'session/new',
    KIMI_STARTUP_TIMEOUT_MS,
  )
  if (!session.sessionId) throw new Error('KimiRuntime: session/new returned no sessionId')
  return { nativeSessionId: session.sessionId, runtimeSessionId: session.sessionId }
}

export function classifyKimiResumeFailure(
  error: unknown,
): RuntimeWorkerResumeInvalidReason | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as { code?: unknown; message?: unknown; data?: unknown }
  if (
    record.code === -32602 &&
    typeof record.message === 'string' &&
    record.message.startsWith('Invalid params: Unknown sessionId:')
  ) {
    return 'not_found'
  }
  return undefined
}

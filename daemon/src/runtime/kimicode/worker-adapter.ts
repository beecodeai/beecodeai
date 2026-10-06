import { parseModelWithContextWindow } from '../../services/model-utils'
import { resolveExternalProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { createKimiConnection, type KimiConnection } from './client-connection'
import { KimiCodeRuntimeSession } from './KimiCodeRuntimeSession'
import { terminateKimiProcess, withKimiTimeout } from './process-cleanup'

export { RuntimeWorkerResumeInvalidError as KimiWorkerResumeInvalidError }

export interface KimiWorkerStartConfig extends ResolvedWorkerConfig {
  providerEnv: Record<string, string>
}

export async function createKimiWorkerSession(
  config: KimiWorkerStartConfig,
): Promise<KimiCodeRuntimeSession> {
  const product = await resolveExternalProduct('kimi')
  if (!product) {
    throw new Error('Kimi Code is unavailable: kimi is not installed or could not be started')
  }
  const connection = await createKimiConnection(
    { ...stripRuntimeProviderEnv(config.runtimeEnv), ...mapKimiProviderEnv(config.providerEnv) },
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
    return {
      KIMI_MODEL_PROVIDER_TYPE: 'anthropic',
      KIMI_MODEL_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
      KIMI_MODEL_BASE_URL: env.ANTHROPIC_BASE_URL,
      KIMI_MODEL_NAME: parseModelWithContextWindow(env.ANTHROPIC_MODEL)?.clean ?? '',
    }
  }
  if (env.OPENAI_API_KEY) {
    if (!env.OPENAI_BASE_URL?.trim()) {
      throw new Error('Kimi Code: OPENAI_BASE_URL is required in provider env')
    }
    return {
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_API_KEY: env.OPENAI_API_KEY,
      KIMI_MODEL_BASE_URL: env.OPENAI_BASE_URL,
      KIMI_MODEL_NAME: parseModelWithContextWindow(env.OPENAI_MODEL)?.clean ?? '',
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

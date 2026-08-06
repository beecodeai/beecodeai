import { parseModelWithContextWindow } from '../../services/model-utils'
import { taskRoot } from '../../services/task-paths'
import {
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
  type WorkerStartConfig,
} from '../worker/worker-protocol'
import type { KimiHarness, KimiSession } from './KimiCodeRuntimeSession'
import { KimiCodeRuntimeSession } from './KimiCodeRuntimeSession'

export { RuntimeWorkerResumeInvalidError as KimiWorkerResumeInvalidError }

export interface KimiWorkerStartConfig extends WorkerStartConfig {
  providerEnv: Record<string, string>
}

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createKimiWorkerSession(
  config: KimiWorkerStartConfig,
): Promise<KimiCodeRuntimeSession> {
  applyKimiWorkerEnv(config)
  const { ErrorCodes, createKimiHarness } = await import('@botiverse/kimi-code-sdk')
  let harness: ReturnType<typeof createKimiHarness>
  try {
    harness = createKimiHarness({})
  } catch (error) {
    throw new Error(`Kimi Code harness creation failed: ${(error as Error).message}`, {
      cause: error,
    })
  }

  try {
    const rawRpc = (harness as unknown as Record<string, unknown>).rpc as {
      core: { getKaos(): Promise<{ withEnv(env: Record<string, string>): unknown }> }
    }
    const baseKaos = await rawRpc.core.getKaos()
    const sessionKaos = baseKaos.withEnv({ BEECODEAI_TASK_DIR: taskRoot(config.taskId) })
    const runtimeSessionId = config.runtimeSessionId ?? config.sessionId
    let session: KimiSession
    if (config.runtimeSessionId) {
      try {
        session = (await harness.resumeSession({
          id: runtimeSessionId,
          kaos: sessionKaos as never,
        })) as unknown as KimiSession
      } catch (error) {
        const reason = classifyKimiResumeFailure(error, ErrorCodes)
        if (reason) {
          throw new RuntimeWorkerResumeInvalidError(
            reason,
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
        throw error
      }
    } else {
      session = (await harness.createSession({
        id: runtimeSessionId,
        workDir: config.workdir,
        permission: 'yolo',
        kaos: sessionKaos as never,
      })) as unknown as KimiSession
    }
    return new KimiCodeRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId: session.id,
      harness: harness as unknown as KimiHarness,
      session,
      systemPrompt: config.systemPrompt,
    })
  } catch (error) {
    try {
      await harness.close()
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Kimi worker startup cleanup failed')
    }
    throw error
  }
}

function applyKimiWorkerEnv(config: KimiWorkerStartConfig): void {
  const env = config.providerEnv
  const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.OPENAI_API_KEY || env.KIMI_API_KEY
  if (!apiKey) {
    throw new Error(
      'Kimi Code: no API key found in provider env ' +
        '(need ANTHROPIC_AUTH_TOKEN, OPENAI_API_KEY, or KIMI_API_KEY)',
    )
  }
  if (env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_BASE_URL?.trim()) {
    throw new Error('Kimi Code: ANTHROPIC_BASE_URL is required in provider env')
  }
  if (env.OPENAI_API_KEY && !env.OPENAI_BASE_URL?.trim()) {
    throw new Error('Kimi Code: OPENAI_BASE_URL is required in provider env')
  }

  delete process.env.BEECODEAI_AGENT_ID
  delete process.env.BEECODEAI_TASK_ID
  process.env.BEECODEAI_AGENT_ID = config.agentId
  process.env.BEECODEAI_TASK_ID = config.taskId

  if (env.ANTHROPIC_AUTH_TOKEN) {
    process.env.KIMI_MODEL_PROVIDER_TYPE = 'anthropic'
    process.env.KIMI_MODEL_API_KEY = env.ANTHROPIC_AUTH_TOKEN
    process.env.KIMI_MODEL_BASE_URL = env.ANTHROPIC_BASE_URL ?? ''
    process.env.KIMI_MODEL_NAME = parseModelWithContextWindow(env.ANTHROPIC_MODEL)?.clean ?? ''
    return
  }
  if (env.OPENAI_API_KEY) {
    process.env.KIMI_MODEL_PROVIDER_TYPE = 'openai'
    process.env.KIMI_MODEL_API_KEY = env.OPENAI_API_KEY
    process.env.KIMI_MODEL_BASE_URL = env.OPENAI_BASE_URL ?? ''
    process.env.KIMI_MODEL_NAME = parseModelWithContextWindow(env.OPENAI_MODEL)?.clean ?? ''
    return
  }
  process.env.KIMI_MODEL_PROVIDER_TYPE = 'kimi'
  process.env.KIMI_MODEL_API_KEY = env.KIMI_API_KEY!
  process.env.KIMI_MODEL_BASE_URL = env.KIMI_BASE_URL ?? ''
  process.env.KIMI_MODEL_NAME =
    parseModelWithContextWindow(env.KIMI_MODEL)?.clean ?? 'kimi-for-coding'
}

function classifyKimiResumeFailure(
  error: unknown,
  errorCodes: {
    SESSION_NOT_FOUND: string
    SESSION_STATE_NOT_FOUND: string
    SESSION_STATE_INVALID: string
  },
): RuntimeWorkerResumeInvalidReason | undefined {
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  if (code === errorCodes.SESSION_NOT_FOUND) return 'not_found'
  if (code === errorCodes.SESSION_STATE_NOT_FOUND || code === errorCodes.SESSION_STATE_INVALID) {
    return 'corrupt'
  }
  return undefined
}

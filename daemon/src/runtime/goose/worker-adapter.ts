import { resolveExternalProduct } from '../external-product'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { createGooseConnection, type GooseConnection } from './client-connection'
import { mapGooseProviderEnv } from './config'
import { GooseRuntimeSession } from './GooseRuntimeSession'
import { terminateGooseProcess, withGooseTimeout } from './process-cleanup'

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createGooseWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<GooseRuntimeSession> {
  if (!config.providerEnv) throw new Error('Goose Worker start config is missing providerEnv')
  if (!config.sessionDir) throw new Error('Goose Worker start config is missing sessionDir')
  const provider = mapGooseProviderEnv(config.providerEnv)
  const product = await resolveExternalProduct('goose')
  if (!product)
    throw new Error('Goose is unavailable: goose is not installed or could not be started')
  const connection = await createGooseConnection(
    {
      ...provider,
      env: { ...config.runtimeEnv, ...provider.env, GOOSE_PATH_ROOT: config.sessionDir },
    },
    config.workdir,
    product.executable,
  )
  try {
    const extSessionId = await createOrLoadSession(connection, config)
    if (config.systemPrompt) {
      try {
        await withGooseTimeout(
          connection.conn.extMethod('_goose/unstable/session/system-prompt/set', {
            sessionId: extSessionId,
            mode: 'append',
            key: 'beecodeai',
            text: config.systemPrompt,
          }),
          'system-prompt/set',
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          `GooseRuntime: failed to set system prompt. Ensure goose >= 1.41.0 is installed. ${message}`,
          { cause: error },
        )
      }
    }
    return new GooseRuntimeSession({
      sessionId: config.sessionId,
      extSessionId,
      conn: connection.conn,
      proc: connection.proc,
      terminalManager: connection.terminalManager,
      onUpdate: connection.onUpdate,
    })
  } catch (error) {
    try {
      await closeGooseConnection(connection)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Goose Worker startup failed and cleanup failed',
      )
    }
    throw error
  }
}

async function createOrLoadSession(
  connection: GooseConnection,
  config: ResolvedWorkerConfig,
): Promise<string> {
  if (config.runtimeSessionId) {
    try {
      await withGooseTimeout(
        connection.conn.loadSession({
          sessionId: config.runtimeSessionId,
          cwd: config.workdir,
          mcpServers: [],
        }),
        'session/load',
      )
    } catch (error) {
      const reason = classifyGooseResumeFailure(error)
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
  const session = await withGooseTimeout(
    connection.conn.newSession({ cwd: config.workdir, mcpServers: [] }),
    'session/new',
  )
  if (!session.sessionId) throw new Error('GooseRuntime: session/new returned no sessionId')
  return session.sessionId
}

/**
 * Goose 1.41 ACP reports a missing persisted session as JSON-RPC -32002 with
 * the exact `Session not found:` payload. Everything else remains fatal until
 * Goose exposes a stable, separately testable corrupt/incompatible code.
 */
export function classifyGooseResumeFailure(
  error: unknown,
): RuntimeWorkerResumeInvalidReason | undefined {
  if (!error || typeof error !== 'object') return undefined
  const { code, data } = error as { code?: unknown; data?: unknown }
  if (code === -32002 && typeof data === 'string' && data.startsWith('Session not found:')) {
    return 'not_found'
  }
  return undefined
}

async function closeGooseConnection(connection: GooseConnection): Promise<void> {
  const errors: unknown[] = []
  try {
    await connection.terminalManager.shutdown()
  } catch (error) {
    errors.push(error)
  }
  try {
    await terminateGooseProcess(connection.proc)
  } catch (error) {
    errors.push(error)
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'Goose Worker startup cleanup failed')
}

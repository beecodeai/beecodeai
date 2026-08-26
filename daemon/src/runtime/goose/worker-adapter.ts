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
import { decodeGooseSessionIdentity, encodeGooseSessionIdentity } from './session-identity'

const MINIMUM_GOOSE_VERSION = [1, 47, 0] as const
const GOOSE_TOOL_GUIDANCE = `## Goose file tools

- Use \`rg\` to search files and text.
- Use shell commands such as \`cat\` or \`sed\` to read text files.
- There is no dedicated Read tool; use the shell for file reading and other commands.`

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
  requireSupportedGooseVersion(product.version)
  const connection = await createGooseConnection(
    {
      ...provider,
      env: { ...config.runtimeEnv, ...provider.env, GOOSE_PATH_ROOT: config.sessionDir },
    },
    config.workdir,
    product.executable,
  )
  try {
    const { nativeSessionId, runtimeSessionId } = await createOrLoadSession(connection, config)
    if (config.systemPrompt) {
      try {
        await withGooseTimeout(
          connection.conn.extMethod('_goose/unstable/session/system-prompt/set', {
            sessionId: nativeSessionId,
            mode: 'append',
            key: 'beecodeai',
            text: `${config.systemPrompt}\n\n${GOOSE_TOOL_GUIDANCE}`,
          }),
          'system-prompt/set',
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(
          `GooseRuntime: failed to set system prompt. Ensure goose >= 1.47.0 is installed. ${message}`,
          { cause: error },
        )
      }
    }
    return new GooseRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId,
      extSessionId: nativeSessionId,
      conn: connection.conn,
      proc: connection.proc,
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

function requireSupportedGooseVersion(rawVersion: string): void {
  const match = rawVersion.match(/(\d+)\.(\d+)\.(\d+)/)
  const version = match?.slice(1, 4).map(Number)
  const supported = version?.some(
    (part, index) =>
      part > MINIMUM_GOOSE_VERSION[index] &&
      version.slice(0, index).every((value, prefix) => value === MINIMUM_GOOSE_VERSION[prefix]),
  )
  const equal = version?.every((part, index) => part === MINIMUM_GOOSE_VERSION[index])
  if (!supported && !equal) {
    throw new Error(`Goose >= 1.47.0 is required; found ${rawVersion}`)
  }
}

async function createOrLoadSession(
  connection: GooseConnection,
  config: ResolvedWorkerConfig,
): Promise<{ nativeSessionId: string; runtimeSessionId: string }> {
  if (config.runtimeSessionId) {
    const nativeSessionId = decodeGooseSessionIdentity(config.taskId, config.runtimeSessionId)
    try {
      await withGooseTimeout(
        connection.conn.loadSession({
          sessionId: nativeSessionId,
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
    return { nativeSessionId, runtimeSessionId: config.runtimeSessionId }
  }
  const session = await withGooseTimeout(
    connection.conn.newSession({ cwd: config.workdir, mcpServers: [] }),
    'session/new',
  )
  if (!session.sessionId) throw new Error('GooseRuntime: session/new returned no sessionId')
  return {
    nativeSessionId: session.sessionId,
    runtimeSessionId: encodeGooseSessionIdentity(config.taskId, session.sessionId),
  }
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
  await terminateGooseProcess(connection.proc)
}

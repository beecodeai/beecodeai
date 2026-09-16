import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import {
  createDeepSeekHarnessConnection,
  type DeepSeekHarnessConnection,
} from './client-connection'
import { resolveDeepSeekHarnessProvider } from './config'
import { DeepSeekHarnessRuntimeSession } from './DeepSeekHarnessRuntimeSession'
import { terminateDeepSeekHarnessProcess, withDeepSeekHarnessTimeout } from './process-cleanup'
import { resolveDeepSeekHarnessProduct } from './version'

export async function createDeepSeekHarnessWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<DeepSeekHarnessRuntimeSession> {
  if (!config.providerEnv) throw new Error('DeepSeek Harness Worker config is missing providerEnv')
  if (!config.deepseekHarnessPatch) {
    throw new Error('DeepSeek Harness Worker config is missing its launch patch')
  }
  const provider = resolveDeepSeekHarnessProvider(config.modelApi, config.providerEnv)
  const product = await resolveDeepSeekHarnessProduct(config.runtimeEnv)
  if (!product) {
    throw new Error('DeepSeek Harness is unavailable: dsh is not installed or could not be started')
  }
  const connection = await createDeepSeekHarnessConnection({
    env: config.runtimeEnv,
    workdir: config.workdir,
    executable: product.executable,
    nodeExecutable: product.nodeExecutable,
    patchPath: config.deepseekHarnessPatch,
    apiKey: provider.apiKey,
  })
  try {
    const runtimeSessionId = await createOrResumeSession(connection, config)
    return new DeepSeekHarnessRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId,
      conn: connection.conn,
      proc: connection.proc,
      onUpdate: connection.onUpdate,
      takePermissionFailure: connection.takePermissionFailure,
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
        connection.conn.resumeSession({
          sessionId: config.runtimeSessionId,
          cwd: config.workdir,
          mcpServers: [],
        }),
        'session/resume',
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
  const session = await withDeepSeekHarnessTimeout(
    connection.conn.newSession({ cwd: config.workdir, mcpServers: [] }),
    'session/new',
  )
  if (!session.sessionId) throw new Error('DeepSeek Harness session/new returned no sessionId')
  return session.sessionId
}

export function classifyDeepSeekHarnessResumeFailure(
  error: unknown,
): RuntimeWorkerResumeInvalidReason | undefined {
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

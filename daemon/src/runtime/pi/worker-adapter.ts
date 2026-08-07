import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { getPiCliPath } from './config'
import { buildImageReadGuardExtension } from './hooks'
import { PiRuntimeSession } from './PiRuntimeSession'

interface PiRpcClient {
  process: { pid: number } | null
  start(): Promise<void>
  stop(): Promise<void>
  onEvent(listener: (event: unknown) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  abort(): Promise<void>
}

export type PiResumeInvalidReason = RuntimeWorkerResumeInvalidReason
export { RuntimeWorkerResumeInvalidError as PiResumeInvalidError }

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createPiWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<PiRuntimeSession> {
  if (!config.provider || !config.modelId || !config.sessionDir) {
    throw new Error('Pi Worker start config is missing provider, modelId, or sessionDir')
  }
  const runtimeSessionId = config.runtimeSessionId ?? config.sessionId
  const imageGuard = buildImageReadGuardExtension(config.modelId)
  const runtimeEnv = { ...config.runtimeEnv, ...config.providerEnv, ...imageGuard.env }
  const args = config.runtimeSessionId
    ? ['--session', runtimeSessionId, '--session-dir', config.sessionDir]
    : ['--session-id', runtimeSessionId, '--session-dir', config.sessionDir]
  if (config.systemPrompt) args.push('--append-system-prompt', config.systemPrompt)
  args.push(...imageGuard.args)

  const { RpcClient } = await import('@earendil-works/pi-coding-agent')
  const rpcClient = new RpcClient({
    cliPath: getPiCliPath(),
    cwd: config.workdir,
    provider: config.provider,
    model: config.modelId,
    env: runtimeEnv,
    args,
  }) as unknown as PiRpcClient

  try {
    await rpcClient.start()
  } catch (error) {
    if (config.runtimeSessionId) {
      const reason = classifyPiResumeFailure(error)
      if (reason) {
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          error instanceof Error ? error.message : String(error),
          error,
        )
      }
    }
    throw error
  }
  const pid = rpcClient.process?.pid
  if (pid == null) {
    try {
      await rpcClient.stop()
    } catch {
      // best-effort after an incomplete SDK start
    }
    throw new Error('Pi worker RpcClient started without a PID')
  }
  return new PiRuntimeSession(
    config.sessionId,
    rpcClient,
    pid,
    { provider: config.provider, modelId: config.modelId },
    imageGuard,
    runtimeSessionId,
  )
}

export function classifyPiResumeFailure(error: unknown): PiResumeInvalidReason | undefined {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (/session[^\n]*(not found|does not exist)|no session[^\n]*found/.test(message)) {
    return 'not_found'
  }
  if (
    /corrupt|malformed|invalid json|parse error|unexpected token|not a valid pi session/.test(
      message,
    )
  ) {
    return 'corrupt'
  }
  if (/incompatible|unsupported session|session version|schema version/.test(message)) {
    return 'incompatible'
  }
  return undefined
}

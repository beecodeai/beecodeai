import {
  classifyServerResourceError,
  materializeResource,
  type ResourceFailureReason,
  ResourceMaterializationError,
} from './resource-materialization'
import type {
  CredentialMaterialization,
  ExecutionContext,
  ProviderMaterialization,
  SessionServerClient,
} from './server-client'
import type { EnsureSessionRequest, PreparedRuntime } from './session-manager-contract'

/** 资源熔断恢复时，任务已关闭或 Agent 已停用：收敛 ended，不按 prepare 失败处理。 */
export class RecoveryTargetEndedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RecoveryTargetEndedError'
  }
}

export interface SessionMaterialization {
  context: ExecutionContext
  credentials: CredentialMaterialization[]
  credentialFailures: ReadonlyMap<number, ResourceFailureReason>
  repoPreparationWarning?: string
  provider: ProviderMaterialization | null
}

export interface SessionPrepareOptions<TPreflight = void> {
  preflight?(request: EnsureSessionRequest, signal: AbortSignal): Promise<TPreflight> | TPreflight
  server: Pick<
    SessionServerClient,
    'getExecutionContext' | 'materializeCredential' | 'materializeProvider'
  >
  pruneCredentials?(request: EnsureSessionRequest, declaredIds: readonly number[]): Promise<void>
  materialize(
    request: EnsureSessionRequest,
    credential: CredentialMaterialization,
    signal: AbortSignal,
  ): Promise<void>
  openRuntime(
    request: EnsureSessionRequest,
    materialization: SessionMaterialization,
    signal: AbortSignal,
    preflight: TPreflight,
  ): Promise<PreparedRuntime>
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
}

async function materializeRequiredResource<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  // 保留原始失败作为 cause：分类只留 reason，诊断信息（如哪个字段校验失败）在根因里。
  const captured: { cause?: unknown } = {}
  const result = await materializeResource(
    async () => {
      try {
        return await operation()
      } catch (error) {
        captured.cause ??= error
        throw classifyServerResourceError(error)
      }
    },
    { signal },
  )
  if (result.status === 'failed')
    throw new ResourceMaterializationError(result.reason, false, { cause: captured.cause })
  return result.value
}

export function createSessionPrepare<TPreflight = void>(
  options: SessionPrepareOptions<TPreflight>,
): (request: EnsureSessionRequest, signal: AbortSignal) => Promise<PreparedRuntime> {
  return async (request, signal) => {
    throwIfAborted(signal)
    const preflight = options.preflight ? await options.preflight(request, signal) : undefined
    throwIfAborted(signal)
    const context = await materializeRequiredResource(
      () => options.server.getExecutionContext(request),
      signal,
    )
    throwIfAborted(signal)

    // 资源熔断恢复专用：任务已关闭或 Agent 已停用时，不再物化 runtime；
    // 由 SessionManager 收敛 ended（不是 prepare 失败）。
    if (
      request.recovery &&
      (context.task.status !== 'open' || !context.task.agentIds.includes(request.agentId))
    ) {
      throw new RecoveryTargetEndedError(
        `recovery target ended: task=${context.task.status} agentActive=${context.task.agentIds.includes(request.agentId)}`,
      )
    }

    // 上次准备时落盘的副本按当前 tasks.credentialIds 裁剪：撤回后即使 daemon 离线，下次准备也清掉。
    await options.pruneCredentials?.(request, context.task.credentialIds)

    // 目标 C：会话启动不预载任何凭证（库级/任务级都不预载）。
    // 凭证只在 Agent 执行 credential use 时按需物化；未使用不落盘。
    const credentials: CredentialMaterialization[] = []
    const credentialFailures = new Map<number, ResourceFailureReason>()

    const providerId = context.agent.providerId
    const provider = providerId
      ? await materializeRequiredResource(
          () => options.server.materializeProvider(request.sessionId, providerId),
          signal,
        )
      : null
    throwIfAborted(signal)
    // prepare 失败直接上抛：凭证归 Task Agent，不按会话回滚（失败时也没有本会话写入的凭证）。
    return await options.openRuntime(
      request,
      { context, credentials, credentialFailures, provider },
      signal,
      preflight as TPreflight,
    )
  }
}

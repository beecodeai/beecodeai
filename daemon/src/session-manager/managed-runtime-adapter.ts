import {
  attachSessionToLocalModelGateway,
  getActiveLocalModelGateway,
} from '../local-model-gateway/service'
import type { RuntimeResourceScope } from '../resources/interface'
import { resolveContextCompactionPercent } from '../runtime/compaction-capability'
import type { RuntimeSessionHandle } from '../runtime/interface'
import type { ManagedRuntimeType } from '../runtime/managed-runtime-manifest'
import { resolvePiContextWindow } from '../runtime/pi/config'
import { runtimeInfoFromContextUsage } from '../runtime/runtime-info'
import { getAgentWorkdirLoginEnvironment } from '../services/login-shell'
import { parseModelWithContextWindow } from '../services/model-utils'
import type { AgentContext } from '../services/system-prompt'
import type { WorkerInitialization } from '../services/worker-initialization'
import type { SessionRegistry } from '../session/registry'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { resolveRuntimeModelConfig } from './resolved-model-config'
import type { EnsureSessionRequest, PreparedRuntime } from './session-manager-contract'
import type { SessionMaterialization } from './session-prepare'

export interface ManagedRuntimeCheckpointBinding {
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: ManagedRuntimeType
  runtimeSessionId: string
  /** 服务端会话的 createdAt；只在新建断点行时写入。 */
  sessionCreatedAt?: number | null
}

interface ManagedWorker {
  handle: { runtimeSessionId: string }
  workerInstanceId?: string
  messageStorePath: string
  activate(): Promise<void>
  abort(projectFinalWatermark?: boolean): Promise<void>
  warnings: string[]
}

interface ManagedRuntimeRegistry {
  registerPlaceholder(
    sessionId: number,
    identity: { taskId: number; agentId: number; runtimeType: string },
  ): unknown
  attachTurnQueue(sessionId: number): unknown
  openWorkerSession(args: {
    sessionId: number
    agentId: number
    taskId: number
    runtimeType: ManagedRuntimeType
    runtimeSession: ManagedWorker['handle']
    messageStorePath: string
    workerInstanceId?: string
  }): unknown
  discardOpeningSession(sessionId: number): void
  discardWorkerSetupSession(sessionId: number): void
  close(sessionId: number, options: { closeCause: string }): Promise<unknown>
  settleBackgroundAfterInterrupt(sessionId: number): void
  get(sessionId: number):
    | {
        status: string
        turnQueue: TurnQueue<QueuedTaskEvent>
        session: RuntimeSessionHandle
        contextCompactionPercent?: number
      }
    | undefined
}

export class ManagedRuntimeTerminatedError extends Error {
  constructor(readonly cause: unknown) {
    super('managed Runtime terminated while close failed', { cause })
    this.name = 'ManagedRuntimeTerminatedError'
  }
}

export interface OpenManagedRuntimeOptions {
  registry: ManagedRuntimeRegistry | SessionRegistry
  createWorker(options: {
    registry: SessionRegistry
    serverUrl: string
    computerToken: string
    scope: RuntimeResourceScope
    sessionId: number
    taskId: number
    agentId: number
    workdir: string
    context: AgentContext
    providerEnv: Record<string, string>
    modelApi?: 'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'google.generative-ai'
    modelProviderId?: number
    originalBaseUrl?: string
    builtinModel?: string
    reasoningEffort?: string
    toolsMode?: 'native' | 'ptc' | 'codemode'
    contextCompactionPercent?: number | null
    runtimeSessionId: string | undefined
    runtimeType: ManagedRuntimeType
    initialization?: WorkerInitialization
    /** 会话 abort 信号：prepare 被取消时终止正在启动的 Worker。 */
    signal?: AbortSignal
    onScopeCleanup(sessionId: number): void
  }): Promise<ManagedWorker>
  createScope(sessionId: number): Promise<RuntimeResourceScope>
  unregisterScope(sessionId: number): void
  bindSessionCheckpoint(binding: ManagedRuntimeCheckpointBinding): void
  startEventDriver(
    sessionId: number,
    turnQueue: TurnQueue<QueuedTaskEvent>,
    session: RuntimeSessionHandle,
  ): void
  request: EnsureSessionRequest
  serverUrl: string
  computerToken: string
  materialization: SessionMaterialization
  workdir: string
  initialization?: WorkerInitialization
  runtimeSessionId: string | null
  signal: AbortSignal
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Session preparation aborted', 'AbortError')
}

function toAgentContext(materialization: SessionMaterialization): AgentContext {
  const { context } = materialization
  return {
    agent: {
      id: context.agent.id,
      name: context.agent.name,
      description: context.agent.description,
    },
    repo: {
      id: context.repo.id,
      repoType: context.repo.repoType,
      gitUrl: context.repo.gitUrl,
      branch: context.repo.branch ?? '',
      description: context.repo.description,
      subdirectory: context.repo.subdirectory,
      localPath: context.repo.localPath,
    },
    taskId: context.task.id,
    agentMemory: context.agentMemory,
    repoPreparationWarning: materialization.repoPreparationWarning,
  }
}

export async function openManagedRuntime(
  options: OpenManagedRuntimeOptions,
): Promise<PreparedRuntime> {
  const sessionId = options.request.sessionId
  const registry = options.registry as ManagedRuntimeRegistry
  throwIfAborted(options.signal)
  registry.registerPlaceholder(sessionId, {
    taskId: options.request.taskId,
    agentId: options.request.agentId,
    runtimeType: options.materialization.context.agent.runtimeType,
  })
  registry.attachTurnQueue(sessionId)

  let worker: ManagedWorker | undefined
  let published = false
  let gatewayToken: string | null = null
  const unregisterScope = (targetSessionId: number): void => {
    if (gatewayToken) {
      try {
        getActiveLocalModelGateway()?.unregisterSession(gatewayToken)
      } catch (error) {
        console.error(
          `[performance] gateway unregister failed for session ${targetSessionId}: ${String(error)}`,
        )
      }
      gatewayToken = null
    }
    options.unregisterScope(targetSessionId)
  }
  try {
    const modelConfig = resolveRuntimeModelConfig(options.materialization)
    const originalBaseUrl = modelConfig.originalBaseUrl ?? null
    let providerEnv = modelConfig.providerEnv
    // 自配 Provider 恒定经本机网关；网关惰性启动。
    if (originalBaseUrl) {
      try {
        const loginEnv = await getAgentWorkdirLoginEnvironment(
          options.request.taskId,
          options.request.agentId,
          options.workdir,
        )
        const attached = await attachSessionToLocalModelGateway({
          providerEnv,
          originalBaseUrl,
          sessionId,
          taskId: options.request.taskId,
          agentId: options.request.agentId,
          runtimeType: options.materialization.context.agent.runtimeType,
          providerId: modelConfig.modelProviderId ?? null,
          modelApi: modelConfig.modelApi ?? null,
          loginEnv,
        })
        providerEnv = attached.providerEnv
        gatewayToken = attached.token
      } catch (error) {
        // fail-open：注册失败不阻断模型请求
        console.error(
          `[performance] gateway registration failed for session ${sessionId}: ${String(error)}`,
        )
      }
    }
    const runtimeType = options.materialization.context.agent.runtimeType
    const rawModel =
      providerEnv.ANTHROPIC_MODEL ??
      providerEnv.OPENAI_MODEL ??
      providerEnv.CODEBUDDY_MODEL ??
      providerEnv.CLAUDE_CODE_MODEL ??
      ''
    const parsedModel = parseModelWithContextWindow(rawModel)
    const configuredWindow = Number(providerEnv.OPENAI_MODEL_CONTEXT_WINDOW ?? '')
    const declaredWindow =
      parsedModel?.contextWindow ??
      (Number.isFinite(configuredWindow) && configuredWindow > 0 ? configuredWindow : undefined)
    // 自配 Provider 走本机网关，只有原始 baseUrl 能判断是不是官方端点；没有网关时用 provider env。
    const piWindow =
      runtimeType === 'pi'
        ? resolvePiContextWindow({
            modelId: parsedModel?.clean ?? rawModel,
            baseUrl:
              originalBaseUrl ??
              providerEnv.OPENAI_BASE_URL ??
              providerEnv.ANTHROPIC_BASE_URL ??
              providerEnv.DEEPSEEK_BASE_URL,
          })
        : undefined
    // Claude/CodeBuddy 内置模型通常 200K；没有后缀时用 200K 作为 autoCompactWindow 基准。
    const windowTokens =
      declaredWindow ??
      piWindow ??
      (runtimeType === 'claude' || runtimeType === 'codebuddy' ? 200_000 : undefined)
    const contextCompactionPercent = resolveContextCompactionPercent(
      runtimeType,
      options.materialization.context.agent.contextCompactionPercent ?? null,
      windowTokens,
    )
    const scope = await options.createScope(sessionId)
    throwIfAborted(options.signal)
    worker = await options.createWorker({
      registry: options.registry as SessionRegistry,
      serverUrl: options.serverUrl,
      computerToken: options.computerToken,
      scope,
      sessionId,
      taskId: options.request.taskId,
      agentId: options.request.agentId,
      workdir: options.workdir,
      context: toAgentContext(options.materialization),
      providerEnv,
      modelApi: modelConfig.modelApi,
      modelProviderId: modelConfig.modelProviderId,
      originalBaseUrl: originalBaseUrl ?? undefined,
      ...(modelConfig.builtinModel ? { builtinModel: modelConfig.builtinModel } : {}),
      reasoningEffort: modelConfig.reasoningEffort,
      toolsMode: modelConfig.toolsMode,
      contextCompactionPercent,
      ...(windowTokens ? { contextWindow: windowTokens } : {}),
      runtimeSessionId: options.runtimeSessionId ?? undefined,
      runtimeType: options.materialization.context.agent.runtimeType,
      initialization: options.initialization,
      signal: options.signal,
      onScopeCleanup: unregisterScope,
    })
    throwIfAborted(options.signal)
    await worker.activate()
    throwIfAborted(options.signal)
    registry.openWorkerSession({
      sessionId,
      agentId: options.request.agentId,
      taskId: options.request.taskId,
      runtimeType: options.materialization.context.agent.runtimeType,
      runtimeSession: worker.handle,
      messageStorePath: worker.messageStorePath,
      workerInstanceId: worker.workerInstanceId,
    })
    published = true
    const entry = registry.get(sessionId)
    if (!entry) throw new Error(`managed Runtime ${sessionId} was not published`)
    // 提醒阈值锚定 daemon 解析后的压缩阈值；未实际应用（Kimi/无窗口）保持 undefined，回退 50%。
    if (contextCompactionPercent !== null) {
      entry.contextCompactionPercent = contextCompactionPercent
    }
    options.bindSessionCheckpoint({
      sessionId,
      taskId: options.request.taskId,
      agentId: options.request.agentId,
      sessionCreatedAt: options.request.createdAt ?? null,
      runtimeType: options.materialization.context.agent.runtimeType,
      runtimeSessionId: worker.handle.runtimeSessionId,
    })
    options.startEventDriver(sessionId, entry.turnQueue, entry.session)
  } catch (error) {
    const cleanupErrors: unknown[] = []
    if (worker) {
      try {
        await worker.abort(published)
      } catch (caught) {
        cleanupErrors.push(caught)
      }
    }
    try {
      if (published) registry.discardWorkerSetupSession(sessionId)
      else registry.discardOpeningSession(sessionId)
    } catch (caught) {
      cleanupErrors.push(caught)
    }
    try {
      unregisterScope(sessionId)
    } catch (caught) {
      cleanupErrors.push(caught)
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [error, ...cleanupErrors],
        `managed Runtime setup failed for session ${sessionId}; cleanup also failed`,
      )
    throw error
  }

  return {
    workdir: options.workdir,
    runtimeType: options.materialization.context.agent.runtimeType,
    status: () => {
      // 会话状态统一 snake；运行时适配器内部的 status 是另一套生命周期值，不在这里暴露。
      const status = registry.get(sessionId)?.status
      if (status === 'turn_running') return 'turn_running'
      if (status === 'turn_error') return 'turn_error'
      if (status === 'background_running') return 'background_running'
      return 'idle'
    },
    isClosing: () => registry.get(sessionId)?.status === 'closing',
    interrupt: async () => {
      const entry = registry.get(sessionId)
      if (!entry) throw new Error(`managed Runtime ${sessionId} is unavailable`)
      await entry.session.interrupt()
      // 中断已受理：worker 可能不再补后台活动的结束事实，这里直接收口状态。
      registry.settleBackgroundAfterInterrupt(sessionId)
    },
    getContextUsage: async () => {
      const entry = registry.get(sessionId)
      if (!entry) throw new Error(`managed Runtime ${sessionId} is unavailable`)
      if (!entry.session.getContextUsage)
        return {
          status: 'unavailable' as const,
          reason: 'sdk_not_supported' as const,
          message: 'Runtime does not support context usage',
        }
      return entry.session.getContextUsage()
    },
    getRuntimeInfo: async () => {
      const entry = registry.get(sessionId)
      if (!entry) throw new Error(`managed Runtime ${sessionId} is unavailable`)
      if (entry.session.getRuntimeInfo) return entry.session.getRuntimeInfo()
      const usage = entry.session.getContextUsage
        ? await entry.session.getContextUsage()
        : {
            status: 'unavailable' as const,
            reason: 'sdk_not_supported' as const,
            message: 'Runtime does not support session runtime info',
          }
      return runtimeInfoFromContextUsage(options.materialization.context.agent.runtimeType, usage)
    },
    close: async (reason) => {
      try {
        await registry.close(sessionId, { closeCause: reason })
      } catch (error) {
        // Managed Worker shutdown always kills/reaps and cleans its scope. If
        // Registry already released the entry, execution is conclusively gone;
        // SessionManager must publish runtime_failed rather than retain a dead
        // wrapper for a retry that the one-shot supervisor cannot perform.
        if (registry.get(sessionId) === undefined) {
          console.error(
            `[session-manager] managed Runtime ${sessionId} terminated while close failed`,
            error,
          )
          if (reason === 'runtime_failed') return
          throw new ManagedRuntimeTerminatedError(error)
        }
        throw error
      }
    },
  }
}

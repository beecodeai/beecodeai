import { randomUUID } from 'node:crypto'
import { rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'
import type { RuntimeResourceScope } from '../../resources/interface'
import { getAgentWorkdirLoginEnvironment } from '../../services/login-shell'
import { renderGuardWrappers } from '../../services/real-bin'
import { resolveSelfInvocation } from '../../services/self-invocation'
import { type AgentContext, buildSystemPrompt } from '../../services/system-prompt'
import { taskSessionsDir, taskSessionWrappersDir } from '../../services/task-paths'
import { WORKER_INITIALIZATION_TIMEOUT_MS } from '../../services/worker-initialization'
import type { SessionRegistry } from '../../session/registry'
import { resolveExternalProduct } from '../external-product'
import { assertManagedRuntimeType, type ManagedRuntimeType } from '../managed-runtime-manifest'
import { piSessionDir, resolvePiModel } from '../pi/config'
import { spawnWorkerProcessTree } from './process-tree'
import { runtimeWorkerRegistry } from './runtime-worker-registry'
import { RuntimeWorkerSupervisor } from './runtime-worker-supervisor'
import { type WorkerControlPath, WorkerHttpClient } from './worker-http-client'
import { RuntimeWorkerResumeInvalidError, type WorkerStartConfig } from './worker-protocol'
import { WorkerRuntimeSessionHandle } from './worker-runtime-session-handle'

let daemonCallbackBaseUrl: string | undefined

export { RuntimeWorkerResumeInvalidError } from './worker-protocol'

export function setRuntimeWorkerDaemonBaseUrl(baseUrl: string): void {
  daemonCallbackBaseUrl = baseUrl.replace(/\/$/, '')
}

export interface CreateRuntimeWorkerSessionOptions {
  registry: SessionRegistry
  scope: RuntimeResourceScope
  serverUrl: string
  sessionId: number
  taskId: number
  agentId: number
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  modelProviderId?: number
  runtimeSessionId: string | undefined
  onScopeCleanup?(sessionId: number): void
  runtimeType: ManagedRuntimeType
  initialization?: WorkerStartConfig['initialization']
}

type WorkerAdapterStartConfig = Omit<
  WorkerStartConfig,
  'wrappersDir' | 'serverUrl' | 'daemonUrl' | 'cliBinDir' | 'workerInstanceId'
>

interface RuntimeWorkerDefinition {
  buildStartConfig(
    options: CreateRuntimeWorkerSessionOptions,
    messageStorePath: string,
  ): WorkerAdapterStartConfig
  cleanArtifacts(config: WorkerStartConfig): void
}

const noArtifactCleanup = (_config: WorkerStartConfig) => undefined

const RUNTIME_WORKER_DEFINITIONS = {
  claude: {
    buildStartConfig: createClaudeStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
  codex: {
    buildStartConfig: createCodexStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
  opencode: {
    buildStartConfig: (options, messageStorePath) =>
      createOpenCodeFamilyStartConfig('opencode', options, messageStorePath),
    cleanArtifacts: cleanOpenCodeArtifacts,
  },
  codebuddy: {
    buildStartConfig: createCodeBuddyStartConfig,
    cleanArtifacts: cleanCodeBuddyArtifacts,
  },
  goose: {
    buildStartConfig: createGooseStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
  mimocode: {
    buildStartConfig: (options, messageStorePath) =>
      createOpenCodeFamilyStartConfig('mimocode', options, messageStorePath),
    cleanArtifacts: noArtifactCleanup,
  },
  qwencode: {
    buildStartConfig: createQwenStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
  kimicode: {
    buildStartConfig: createKimiStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
  pi: {
    buildStartConfig: createPiStartConfig,
    cleanArtifacts: noArtifactCleanup,
  },
} satisfies Record<ManagedRuntimeType, RuntimeWorkerDefinition>

const WORKER_RUNTIME_STARTUP_TIMEOUT_MS = 45_000

/** Covers Runtime readiness plus the optional first-start repository initialization. */
export function resolveWorkerStartupTimeoutMs(hasInitialization: boolean): number {
  return (
    WORKER_RUNTIME_STARTUP_TIMEOUT_MS + (hasInitialization ? WORKER_INITIALIZATION_TIMEOUT_MS : 0)
  )
}

export async function createRuntimeWorkerSession(
  options: CreateRuntimeWorkerSessionOptions,
): Promise<{
  handle: WorkerRuntimeSessionHandle
  workerInstanceId: string
  messageStorePath: string
  activate(): Promise<void>
  abort(projectFinalWatermark?: boolean): Promise<void>
  warnings: string[]
}> {
  const requestedRuntimeType: string | undefined = options.runtimeType
  if (!requestedRuntimeType) throw new Error('runtimeType is required for a managed Runtime Worker')
  assertManagedRuntimeType(requestedRuntimeType)
  if (!daemonCallbackBaseUrl)
    throw new Error('runtime Worker daemon callback URL is not initialized')
  const runtimeType = requestedRuntimeType
  const workerInstanceId = randomUUID()
  const definition = RUNTIME_WORKER_DEFINITIONS[runtimeType]
  const messageStorePath = `${taskSessionsDir(options.taskId)}/${options.sessionId}.sqlite`
  const baseStartConfig = definition.buildStartConfig(options, messageStorePath)
  const loginEnvironment = await getAgentWorkdirLoginEnvironment(
    options.taskId,
    options.agentId,
    options.workdir,
  )
  const runtimeProduct =
    runtimeType === 'codebuddy'
      ? await resolveExternalProduct('codebuddy', {
          cwd: options.workdir,
          resolvedEnv: loginEnvironment,
        })
      : undefined
  if (runtimeType === 'codebuddy' && !runtimeProduct)
    throw new Error('CodeBuddy is unavailable: codebuddy is not installed or could not be started')
  const daemonDataDir = getBeecodeaiDir()
  const self = resolveSelfInvocation()
  const controlContext = {
    serverUrl: options.serverUrl,
    daemonUrl: daemonCallbackBaseUrl,
    cliBinDir: dirname(self.executable),
    wrappersDir: taskSessionWrappersDir(options.taskId, options.sessionId),
    ...(runtimeProduct ? { runtimeExecutable: runtimeProduct.executable } : {}),
    ...(runtimeType === 'opencode'
      ? { opencodeConfigDir: join(daemonDataDir, 'opencode-v2-configs', String(options.sessionId)) }
      : {}),
    ...(runtimeType === 'codex' ? { codexCatalogDir: join(daemonDataDir, 'codex-catalogs') } : {}),
  }
  const startConfig: WorkerStartConfig = options.initialization
    ? {
        ...baseStartConfig,
        ...controlContext,
        workerInstanceId,
        initialization: options.initialization,
      }
    : { ...baseStartConfig, ...controlContext, workerInstanceId }
  renderGuardWrappers({
    wrappersDir: startConfig.wrappersDir,
    cliContext: {
      executable: self.executable,
      argsPrefix: self.argsPrefix,
    },
  })
  const supervisor = new RuntimeWorkerSupervisor({
    scope: options.scope,
    startConfig,
    startupTimeoutMs: resolveWorkerStartupTimeoutMs(options.initialization !== undefined),
    onScopeCleanup: (sessionId) => {
      options.onScopeCleanup?.(sessionId)
      // 统一在 scope cleanup 清理 Worker writer-lease（覆盖正常 /api/worker/close、SIGKILL、abort）。
      // 非 ENOENT 失败 throw → cleanupScope 聚合 → shutdown/registry.close 向上暴露。
      cleanStaleLease(messageStorePath, sessionId)
      // Worker 被 SIGKILL 时无法自行删除 session 私有临时文件。Daemon 不创建/读取
      // OpenCode config，但作为受管进程 supervisor 必须回收这个确定性的 scratch path。
      definition.cleanArtifacts(startConfig)
    },
    onUnexpectedExit: (error) => {
      try {
        options.registry.failWorkerSession(options.sessionId, error, workerInstanceId)
      } finally {
        runtimeWorkerRegistry.unregister(options.sessionId, workerInstanceId)
      }
      // lease 清理统一在 onScopeCleanup（cleanupScope）做，覆盖此路径。
    },
    onMessageCommitted: (committedThrough) =>
      options.registry.projectWorkerMessages(options.sessionId, committedThrough),
    spawn: () => {
      return spawnWorkerProcessTree(
        self.executable,
        [
          ...self.argsPrefix,
          '__internal',
          'worker-gate',
          '--session-id',
          String(options.sessionId),
          '--worker-instance-id',
          workerInstanceId,
          '--daemon-url',
          daemonCallbackBaseUrl!,
          '--',
          self.executable,
          ...self.argsPrefix,
          '__internal',
          'worker',
          '--session-id',
          String(options.sessionId),
          '--worker-instance-id',
          workerInstanceId,
          '--daemon-url',
          daemonCallbackBaseUrl!,
        ],
        {
          stdio: ['ignore', 'inherit', 'inherit'],
          cwd: options.workdir,
          env: loginEnvironment,
        },
      )
    },
  })
  runtimeWorkerRegistry.register(options.sessionId, supervisor, workerInstanceId)

  let client: WorkerHttpClient | undefined
  try {
    const { port, result: startResult } = await supervisor.start()

    if (startResult.status === 'resume-invalid') {
      throw new RuntimeWorkerResumeInvalidError(
        startResult.reason as 'not_found' | 'corrupt' | 'incompatible',
        startResult.message,
      )
    }
    if (startResult.status === 'failed') {
      throw new Error(`runtime Worker startup failed: ${startResult.message}`)
    }
    client = new WorkerHttpClient(`http://127.0.0.1:${port}`)
    const activeClient = client
    const request = async (path: WorkerControlPath, body?: unknown): Promise<unknown> => {
      if (path !== '/api/worker/close') {
        return activeClient.request(path, body, supervisor.controlSignal)
      }
      try {
        await supervisor.shutdown(async () => {
          const result = (await activeClient.request(path, body)) as {
            committedThrough: number
          }
          options.registry.projectWorkerMessages(options.sessionId, result.committedThrough)
          return result
        })
        return null
      } finally {
        runtimeWorkerRegistry.unregister(options.sessionId, workerInstanceId)
        // lease 清理统一在 onScopeCleanup（supervisor.shutdown → cleanupScope）做。
      }
    }
    return {
      handle: new WorkerRuntimeSessionHandle(startResult.runtimeSessionId, request, () =>
        supervisor.getCleanupOutcome(),
      ),
      workerInstanceId,
      messageStorePath,
      activate: () => supervisor.activate(),
      abort: async (projectFinalWatermark = false) => {
        try {
          await supervisor.shutdown(async () => {
            const result = (await activeClient.request('/api/worker/close')) as {
              committedThrough: number
            }
            if (projectFinalWatermark) {
              options.registry.projectWorkerMessages(options.sessionId, result.committedThrough)
            }
          })
        } finally {
          runtimeWorkerRegistry.unregister(options.sessionId, workerInstanceId)
        }
      },
      warnings: startResult.warnings,
    }
  } catch (error) {
    try {
      await supervisor.shutdown(async () => {
        throw error
      })
    } finally {
      runtimeWorkerRegistry.unregister(options.sessionId, workerInstanceId)
    }
    throw error
  }
}

function createPiStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  const model = resolvePiModel(options.providerEnv)
  return {
    runtimeType: 'pi',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    sessionDir: piSessionDir(options.taskId),
    provider: model.provider,
    modelId: model.modelId,
    providerEnv: model.extraEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createKimiStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'kimicode',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createGooseStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'goose',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    sessionDir: join(taskSessionsDir(options.taskId), 'goose'),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createQwenStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'qwencode',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createCodeBuddyStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'codebuddy',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    sessionDir: join(getBeecodeaiDir(), 'codebuddy-executables', String(options.sessionId)),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function cleanCodeBuddyArtifacts(config: WorkerStartConfig): void {
  if (!config.sessionDir) return
  rmSync(config.sessionDir, { recursive: true, force: true })
}

function createClaudeStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'claude',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createCodexStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType: 'codex',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.modelProviderId ? { modelProviderId: options.modelProviderId } : {}),
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createOpenCodeFamilyStartConfig(
  runtimeType: 'opencode' | 'mimocode',
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerAdapterStartConfig {
  return {
    runtimeType,
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.modelProviderId ? { modelProviderId: options.modelProviderId } : {}),
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

export function cleanStaleLease(messageStorePath: string, sessionId: number): void {
  // 只把 lease 已清（ENOENT）视为幂等成功；其他 unlink 失败（权限/IO）必须抛出，
  // 由 cleanupScope 聚合进 shutdown 错误（正常 /api/worker/close 向上暴露为 registry.close reject；
  // 异常退出记录为 cleanup failure），不能静默吞。
  try {
    unlinkSync(`${messageStorePath}.writer-lease`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `failed to clean stale writer-lease for session ${sessionId} at ${messageStorePath}: ${(error as Error).message}`,
        { cause: error },
      )
    }
  }
}

/** 回收 OpenCode Worker 无法自行清理的 session 私有 scratch artifacts。 */
function cleanOpenCodeArtifacts(config: WorkerStartConfig): void {
  if (!config.opencodeConfigDir) return
  rmSync(config.opencodeConfigDir, {
    recursive: true,
    force: true,
  })
}

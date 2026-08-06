import { spawn } from 'node:child_process'
import { rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getBeecodeaiDir } from '../../env-config'
import type { RuntimeResourceScope } from '../../resources/interface'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { type AgentContext, buildSystemPrompt } from '../../services/system-prompt'
import { taskSessionsDir } from '../../services/task-paths'
import type { SessionRegistry } from '../../session/registry'
import { stripClaudeProviderEnv } from '../claude/shared'
import { stripCodeBuddyProviderEnv } from '../codebuddy/shared'
import { stripCodexProviderEnv } from '../codex/shared'
import { assertManagedRuntimeType, type ManagedRuntimeType } from '../managed-runtime-manifest'
import { piSessionDir, resolvePiModel } from '../pi/config'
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
  sessionId: string
  taskId: string
  agentId: string
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  modelProviderId?: string
  runtimeSessionId: string | undefined
  onScopeCleanup?(sessionId: string): void
  runtimeType: ManagedRuntimeType
}

interface RuntimeWorkerDefinition {
  buildStartConfig(
    options: CreateRuntimeWorkerSessionOptions,
    messageStorePath: string,
  ): WorkerStartConfig
  injectRuntimeEnvAsProcessEnv: boolean
  cleanArtifacts(sessionId: string): void
}

const noArtifactCleanup = () => undefined

const RUNTIME_WORKER_DEFINITIONS = {
  claude: {
    buildStartConfig: createClaudeStartConfig,
    injectRuntimeEnvAsProcessEnv: true,
    cleanArtifacts: noArtifactCleanup,
  },
  codex: {
    buildStartConfig: createCodexStartConfig,
    injectRuntimeEnvAsProcessEnv: true,
    cleanArtifacts: noArtifactCleanup,
  },
  opencode: {
    buildStartConfig: (options, messageStorePath) =>
      createOpenCodeFamilyStartConfig('opencode', options, messageStorePath),
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: cleanOpenCodeArtifacts,
  },
  codebuddy: {
    buildStartConfig: createCodeBuddyStartConfig,
    injectRuntimeEnvAsProcessEnv: true,
    cleanArtifacts: noArtifactCleanup,
  },
  goose: {
    buildStartConfig: createGooseStartConfig,
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: noArtifactCleanup,
  },
  mimocode: {
    buildStartConfig: (options, messageStorePath) =>
      createOpenCodeFamilyStartConfig('mimocode', options, messageStorePath),
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: noArtifactCleanup,
  },
  qwencode: {
    buildStartConfig: createQwenStartConfig,
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: noArtifactCleanup,
  },
  kimicode: {
    buildStartConfig: createKimiStartConfig,
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: noArtifactCleanup,
  },
  pi: {
    buildStartConfig: createPiStartConfig,
    injectRuntimeEnvAsProcessEnv: false,
    cleanArtifacts: noArtifactCleanup,
  },
} satisfies Record<ManagedRuntimeType, RuntimeWorkerDefinition>

export async function createRuntimeWorkerSession(
  options: CreateRuntimeWorkerSessionOptions,
): Promise<{
  handle: WorkerRuntimeSessionHandle
  messageStorePath: string
  activate(): Promise<void>
  abort(): Promise<void>
}> {
  const requestedRuntimeType: string | undefined = options.runtimeType
  if (!requestedRuntimeType) throw new Error('runtimeType is required for a managed Runtime Worker')
  assertManagedRuntimeType(requestedRuntimeType)
  if (!daemonCallbackBaseUrl)
    throw new Error('runtime Worker daemon callback URL is not initialized')
  const runtimeType = requestedRuntimeType
  const definition = RUNTIME_WORKER_DEFINITIONS[runtimeType]
  const messageStorePath = `${taskSessionsDir(options.taskId)}/${options.sessionId}.sqlite`
  const startConfig = definition.buildStartConfig(options, messageStorePath)
  const workerEnv = definition.injectRuntimeEnvAsProcessEnv ? startConfig.runtimeEnv : undefined
  const supervisor = new RuntimeWorkerSupervisor({
    scope: options.scope,
    startConfig,
    onScopeCleanup: (sessionId) => {
      runtimeWorkerRegistry.unregister(sessionId)
      options.onScopeCleanup?.(sessionId)
      // 统一在 scope cleanup 清理 Worker writer-lease（覆盖正常 /close、SIGKILL、abort）。
      // 非 ENOENT 失败 throw → cleanupScope 聚合 → shutdown/registry.close 向上暴露。
      cleanStaleLease(messageStorePath, sessionId)
      // Worker 被 SIGKILL 时无法自行删除 session 私有临时文件。Daemon 不创建/读取
      // OpenCode config，但作为受管进程 supervisor 必须回收这个确定性的 scratch path。
      definition.cleanArtifacts(sessionId)
    },
    onUnexpectedExit: (error) => {
      options.registry.failWorkerSession(options.sessionId, error)
      // lease 清理统一在 onScopeCleanup（cleanupScope）做，覆盖此路径。
    },
    onMessageCommitted: (committedThrough) =>
      options.registry.projectWorkerMessages(options.sessionId, committedThrough),
    spawn: () => {
      const gateEntry = workerGateEntryPath()
      const entry = workerEntryPath()
      return spawn(
        process.execPath,
        [
          ...process.execArgv,
          gateEntry,
          '--session-id',
          options.sessionId,
          '--daemon-url',
          daemonCallbackBaseUrl!,
          '--',
          process.execPath,
          ...process.execArgv,
          entry,
          '--session-id',
          options.sessionId,
          '--daemon-url',
          daemonCallbackBaseUrl!,
        ],
        {
          stdio: ['ignore', 'inherit', 'inherit'],
          detached: false,
          ...(workerEnv ? { env: workerEnv } : {}),
        },
      )
    },
  })
  runtimeWorkerRegistry.register(options.sessionId, supervisor)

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
      if (path !== '/close') {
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
        runtimeWorkerRegistry.unregister(options.sessionId)
        // lease 清理统一在 onScopeCleanup（supervisor.shutdown → cleanupScope）做。
      }
    }
    return {
      handle: new WorkerRuntimeSessionHandle(startResult.runtimeSessionId, request, () =>
        supervisor.getCleanupOutcome(),
      ),
      messageStorePath,
      activate: () => supervisor.activate(),
      abort: async () => {
        try {
          await supervisor.shutdown(async () => {
            await activeClient.request('/close')
          })
        } finally {
          runtimeWorkerRegistry.unregister(options.sessionId)
        }
      },
    }
  } catch (error) {
    try {
      await supervisor.shutdown(async () => {
        throw error
      })
    } finally {
      runtimeWorkerRegistry.unregister(options.sessionId)
    }
    throw error
  }
}

function createPiStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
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
    runtimeEnv: buildRuntimeEnv({
      agentId: options.agentId,
      taskId: options.taskId,
      extra: model.extraEnv,
    }),
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createKimiStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'kimicode',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createGooseStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'goose',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createQwenStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'qwencode',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createCodeBuddyStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'codebuddy',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: stripCodeBuddyProviderEnv(
      buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    ),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createClaudeStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'claude',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: stripClaudeProviderEnv(
      buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    ),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

function createCodexStartConfig(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
): WorkerStartConfig {
  return {
    runtimeType: 'codex',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: stripCodexProviderEnv(
      buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    ),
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
): WorkerStartConfig {
  return {
    runtimeType,
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir: options.workdir,
    messageStorePath,
    runtimeEnv: buildRuntimeEnv({ agentId: options.agentId, taskId: options.taskId }),
    providerEnv: options.providerEnv,
    ...(options.context ? { systemPrompt: buildSystemPrompt(options.context) } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
  }
}

export function cleanStaleLease(messageStorePath: string, sessionId: string): void {
  // 只把 lease 已清（ENOENT）视为幂等成功；其他 unlink 失败（权限/IO）必须抛出，
  // 由 cleanupScope 聚合进 shutdown 错误（正常 /close 向上暴露为 registry.close reject；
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
function cleanOpenCodeArtifacts(sessionId: string): void {
  rmSync(join(getBeecodeaiDir(), 'opencode-v2-configs', sessionId), {
    recursive: true,
    force: true,
  })
}

function workerEntryPath(): string {
  const current = fileURLToPath(import.meta.url)
  return fileURLToPath(
    new URL(current.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url),
  )
}

function workerGateEntryPath(): string {
  const current = fileURLToPath(import.meta.url)
  return fileURLToPath(
    new URL(
      current.endsWith('.ts') ? './worker-gate-entry.ts' : './worker-gate-entry.js',
      import.meta.url,
    ),
  )
}

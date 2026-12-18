import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getBeecodeaiDir, getEnv } from '../../env-config'
import type { RuntimeResourceScope } from '../../resources/interface'
import { assertGitDependencyReady } from '../../services/git-dependency'
import { getAgentWorkdirLoginEnvironment } from '../../services/login-shell'
import { renderGuardWrappers } from '../../services/real-bin'
import { resolveSelfInvocation } from '../../services/self-invocation'
import type { AgentContext } from '../../services/system-prompt'
import { sessionStorePath, taskSessionWrappersDir } from '../../services/task-paths'
import { WORKER_INITIALIZATION_TIMEOUT_MS } from '../../services/worker-initialization'
import type { SessionRegistry } from '../../session/registry'
import { assertManagedRuntimeType, type ManagedRuntimeType } from '../managed-runtime-manifest'
import { spawnWorkerProcessTree } from './process-tree'
import { getManagedRuntimeWorkerDefinition } from './runtime-worker-definition'
import { runtimeWorkerRegistry } from './runtime-worker-registry'
import {
  RuntimeWorkerFaultInjectionUnavailableError,
  RuntimeWorkerSupervisor,
} from './runtime-worker-supervisor'
import { type WorkerControlPath, WorkerHttpClient } from './worker-http-client'
import { RuntimeWorkerResumeInvalidError, type WorkerStartConfig } from './worker-protocol'
import { WorkerRuntimeSessionHandle } from './worker-runtime-session-handle'

let daemonCallbackBaseUrl: string | undefined

export function setRuntimeWorkerDaemonBaseUrl(baseUrl: string): void {
  daemonCallbackBaseUrl = baseUrl.replace(/\/$/, '')
}

export interface CreateRuntimeWorkerSessionOptions {
  registry: SessionRegistry
  scope: RuntimeResourceScope
  serverUrl: string
  computerToken: string
  sessionId: number
  taskId: number
  agentId: number
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  modelApi?: 'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'google.generative-ai'
  modelProviderId?: number
  /** 改写前的原始 Base URL；host/path 敏感判定使用。 */
  originalBaseUrl?: string
  /** Antigravity 内置模型家族；空/缺省表示默认模型。 */
  builtinModel?: string
  reasoningEffort?: string
  toolsMode?: 'native' | 'ptc' | 'codemode'
  /** 所有 runtime 的上下文压缩阈值；null/缺省按 daemon 默认。 */
  contextCompactionPercent?: number | null
  /** 模型声明的上下文窗口；由 daemon 解析后下传。 */
  contextWindow?: number
  runtimeSessionId: string | undefined
  onScopeCleanup?(sessionId: number): void
  runtimeType: ManagedRuntimeType
  initialization?: WorkerStartConfig['initialization']
  /** 会话 abort 信号：prepare 被取消时终止正在启动的 Worker。 */
  signal?: AbortSignal
}

const WORKER_RUNTIME_STARTUP_TIMEOUT_MS = 90_000

/** Covers Runtime readiness plus the optional repository initialization on every Worker start. */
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
  // PI/Kimi have no shell fallback on Windows; fail before spawning a mute Worker.
  await assertGitDependencyReady(runtimeType)
  const workerInstanceId = randomUUID()
  const definition = getManagedRuntimeWorkerDefinition(runtimeType)
  const messageStorePath = sessionStorePath(options.taskId, options.sessionId)
  const loginEnvironment = await getAgentWorkdirLoginEnvironment(
    options.taskId,
    options.agentId,
    options.workdir,
  )
  const daemonDataDir = getBeecodeaiDir()
  const self = resolveSelfInvocation()
  const controlContext = {
    serverUrl: options.serverUrl,
    computerToken: options.computerToken,
    daemonUrl: daemonCallbackBaseUrl,
    cliBinDir: dirname(self.executable),
    wrappersDir: taskSessionWrappersDir(options.taskId, options.sessionId),
    codexCatalogDir: join(daemonDataDir, 'codex-catalogs'),
    workerInstanceId,
    resolvedEnv: loginEnvironment,
  }
  const startConfig = await definition.buildStartConfig(options, messageStorePath, controlContext)
  if (options.initialization) startConfig.initialization = options.initialization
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
    onScopeCleanup: async (sessionId) => {
      options.onScopeCleanup?.(sessionId)
      // 统一在 scope cleanup 清理 Worker writer-lease（覆盖正常 /api/worker/close、SIGKILL、abort）。
      // 非 ENOENT 失败 throw → cleanupScope 聚合 → shutdown/registry.close 向上暴露。
      cleanStaleLease(messageStorePath, sessionId)
      await definition.cleanPrivateFiles?.(startConfig)
    },
    onUnexpectedExit: (error) => {
      try {
        options.registry.failWorkerSession(options.sessionId, error, workerInstanceId)
      } finally {
        runtimeWorkerRegistry.unregister(options.sessionId, workerInstanceId)
      }
      // lease 清理统一在 onScopeCleanup（cleanupScope）做，覆盖此路径。
    },
    // 中断在适配器预算内没有收口：走既有 close 正常结束 Session（closed，不是 dead），
    // 下一条消息由 Server re-ensure 后从 checkpoint 在新进程里恢复。
    onInterruptUnsettled: () => {
      void options.registry
        .close(options.sessionId, { closeCause: 'interrupted' })
        .catch((error) => {
          console.error(
            `[runtime-worker] failed to close interrupt-unsettled session ${options.sessionId}:`,
            error,
          )
        })
    },
    onAcceptanceTerminationStarted: () => {
      if (!options.registry.beginClose(options.sessionId)) {
        throw new RuntimeWorkerFaultInjectionUnavailableError(
          `runtime Worker session ${options.sessionId} could not enter acceptance termination`,
        )
      }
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
          env: {
            ...loginEnvironment,
            BEECODEAI_ENV: getEnv(),
            BEECODEAI_DIR: daemonDataDir,
          },
        },
      )
    },
  })
  runtimeWorkerRegistry.register(options.sessionId, supervisor, workerInstanceId)

  let client: WorkerHttpClient | undefined
  try {
    const startup = supervisor.start()
    // 会话被 abort 时不等满启动超时（90s + 初始化 120s），立即终止正在启动的 worker。
    let removeAbortListener: () => void = () => undefined
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new DOMException('Session preparation aborted', 'AbortError'))
      if (options.signal?.aborted) {
        onAbort()
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
    })
    // startup 胜出或失败都清理监听；onRejected 同时消化 startup 的 rejection，避免 unhandled。
    void startup.then(removeAbortListener, removeAbortListener)
    const { port, result: startResult } = await Promise.race([startup, aborted])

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

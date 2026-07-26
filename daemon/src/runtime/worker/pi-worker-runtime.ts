import { spawn } from 'node:child_process'
import { unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { RuntimeResourceScope } from '../../resources/interface'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { type AgentContext, buildSystemPrompt } from '../../services/system-prompt'
import { taskSessionsDir } from '../../services/task-paths'
import type { SessionRegistry } from '../../session/registry'
import { piSessionDir, resolvePiModel } from '../pi/config'
import { PiWorkerSupervisor } from './pi-worker-supervisor'
import { runtimeWorkerRegistry } from './runtime-worker-registry'
import { type WorkerControlPath, WorkerHttpClient } from './worker-http-client'
import type { WorkerStartConfig } from './worker-protocol'
import { WorkerRuntimeSessionHandle } from './worker-runtime-session-handle'

let daemonCallbackBaseUrl: string | undefined

export class PiWorkerResumeInvalidError extends Error {
  constructor(
    readonly reason: 'not_found' | 'corrupt' | 'incompatible',
    message: string,
  ) {
    super(message)
    this.name = 'PiWorkerResumeInvalidError'
  }
}

export function setRuntimeWorkerDaemonBaseUrl(baseUrl: string): void {
  daemonCallbackBaseUrl = baseUrl.replace(/\/$/, '')
}

export interface CreatePiWorkerRuntimeSessionOptions {
  registry: SessionRegistry
  scope: RuntimeResourceScope
  sessionId: string
  taskId: string
  agentId: string
  workdir: string
  context: AgentContext | undefined
  providerEnv: Record<string, string>
  runtimeSessionId: string | undefined
  onScopeCleanup?(sessionId: string): void
}

export async function createPiWorkerRuntimeSession(
  options: CreatePiWorkerRuntimeSessionOptions,
): Promise<{
  handle: WorkerRuntimeSessionHandle
  messageStorePath: string
  activate(): Promise<void>
  abort(): Promise<void>
}> {
  if (!daemonCallbackBaseUrl)
    throw new Error('runtime Worker daemon callback URL is not initialized')
  const model = resolvePiModel(options.providerEnv)
  const messageStorePath = `${taskSessionsDir(options.taskId)}/${options.sessionId}.sqlite`
  const startConfig: WorkerStartConfig = {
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
  const supervisor = new PiWorkerSupervisor({
    scope: options.scope,
    onScopeCleanup: (sessionId) => {
      runtimeWorkerRegistry.unregister(sessionId)
      options.onScopeCleanup?.(sessionId)
    },
    onUnexpectedExit: (error) => {
      options.registry.failWorkerSession(options.sessionId, error)
      // Worker 进程已确认退出，但它的 writer 不会 close，writer-lease 文件会残留，
      // 阻碍后续 session 复用同一 store；清理 stale lease（Worker PID 已不存在）。
      try {
        unlinkSync(`${messageStorePath}.writer-lease`)
      } catch {
        // lease 已清或不存在
      }
    },
    onMessageCommitted: (committedThrough) =>
      options.registry.projectWorkerMessages(options.sessionId, committedThrough),
    spawn: () => {
      const entry = workerEntryPath()
      return spawn(
        process.execPath,
        [
          ...process.execArgv,
          entry,
          '--session-id',
          options.sessionId,
          '--daemon-url',
          daemonCallbackBaseUrl!,
        ],
        { stdio: ['ignore', 'inherit', 'inherit'], detached: false },
      )
    },
  })
  runtimeWorkerRegistry.register(options.sessionId, supervisor)

  let client: WorkerHttpClient | undefined
  try {
    const startResult = (await supervisor.startWhenReady(
      async (port) => {
        client = new WorkerHttpClient(`http://127.0.0.1:${port}`)
        return client.request('/start', startConfig, supervisor.controlSignal)
      },
      (result) =>
        typeof result === 'object' &&
        result !== null &&
        'status' in result &&
        result.status === 'resume-invalid',
    )) as
      | { status: 'started'; runtimeSessionId: string }
      | { status: 'resume-invalid'; reason: string; message: string }

    if (startResult.status === 'resume-invalid') {
      throw new PiWorkerResumeInvalidError(
        startResult.reason as 'not_found' | 'corrupt' | 'incompatible',
        startResult.message,
      )
    }
    const activeClient = client
    if (!activeClient) throw new Error('Pi worker became ready without an HTTP client')
    const request = async (path: WorkerControlPath, body?: unknown): Promise<unknown> => {
      if (path !== '/close') {
        return activeClient.request(path, body, supervisor.controlSignal)
      }
      try {
        await supervisor.shutdown(async () => {
          const result = (await activeClient.request('/close')) as { committedThrough: number }
          options.registry.projectWorkerMessages(options.sessionId, result.committedThrough)
          return result
        })
        return null
      } finally {
        runtimeWorkerRegistry.unregister(options.sessionId)
      }
    }
    return {
      handle: new WorkerRuntimeSessionHandle(startResult.runtimeSessionId, request),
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

function workerEntryPath(): string {
  const current = fileURLToPath(import.meta.url)
  return fileURLToPath(
    new URL(current.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url),
  )
}

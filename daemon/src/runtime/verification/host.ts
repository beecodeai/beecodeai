import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeResourceScope } from '../../resources/interface'
import { NoopResourceScope } from '../../resources/noop-scope'
import { getResourceGuard } from '../../resources/resource-guard-singleton'
import type { TaskEvent } from '../../schemas/task-events'
import { buildFirstPrompt } from '../../services/event-first-prompt'
import { formatBatch } from '../../services/event-formatter'
import { SessionMessageReader } from '../../session/message-store/sqlite-store'
import { SessionRegistry } from '../../session/registry'
import type { PromptResult, RuntimeInput } from '../interface'
import type { ManagedRuntimeType } from '../managed-runtime-manifest'
import {
  createRuntimeWorkerSession,
  setRuntimeWorkerDaemonBaseUrl,
} from '../worker/runtime-worker-factory'
import { runtimeWorkerRegistry } from '../worker/runtime-worker-registry'
import type { WorkerRuntimeSessionHandle } from '../worker/worker-runtime-session-handle'
import { startRuntimeVerificationCallbackServer } from './loopback-callback-server'
import type { RuntimeVerificationProviderConfig } from './provider-config'
import type { RuntimeVerificationScenarioName } from './report'

interface RegistryPort {
  registerOpening(sessionId: number): void
  publishWorker(options: {
    sessionId: number
    taskId: number
    agentId: number
    runtimeType: ManagedRuntimeType
    handle: WorkerRuntimeSessionHandle
    messageStorePath: string
    workerInstanceId: string
  }): void
  close(sessionId: number): Promise<void>
  discardOpening(sessionId: number): void
  discardWorker(sessionId: number): void
}

interface CreatedWorker {
  readonly handle: WorkerRuntimeSessionHandle
  readonly workerInstanceId: string
  readonly messageStorePath: string
  readonly warnings: readonly string[]
  activate(): Promise<void>
  abort(projectFinalWatermark?: boolean): Promise<void>
}

interface WorkerFactoryOptions {
  readonly scope: RuntimeResourceScope
  readonly sessionId: number
  readonly taskId: number
  readonly agentId: number
  readonly workdir: string
  readonly providerEnv: Record<string, string>
  readonly modelProviderId: number | undefined
  readonly runtimeSessionId: string | undefined
  readonly runtimeType: ManagedRuntimeType
}

export interface RuntimeVerificationCaseWorkspace {
  readonly taskId: number
  readonly workdir: string
  readonly name: RuntimeVerificationScenarioName
  readonly num: number
}

export interface RuntimeVerificationSession {
  readonly sessionId: number
  readonly taskId: number
  readonly agentId: number
  readonly workdir: string
  readonly num: number
  readonly messageStorePath: string
  readonly runtimeSessionId: string
  readonly workerInstanceId: string
  readonly handle: WorkerRuntimeSessionHandle
  readonly scope: RuntimeResourceScope
  readonly workerPid: number | null
  readonly warnings: readonly string[]
  prompt(input: RuntimeInput): Promise<PromptResult>
  readMessages(): ReturnType<SessionMessageReader['listAfter']>
  readNormalized(): ReturnType<SessionMessageReader['listNormalizedAfter']>
  close(): Promise<void>
  abort(): Promise<void>
  forceKill(): Promise<void>
}

export interface RuntimeVerificationOpenResidue {
  readonly registryEntry: boolean
  readonly workerOwnership: boolean
  readonly registeredScope: boolean
  readonly scopeAlive: boolean
  readonly writerLease: boolean
}

export type RuntimeVerificationOpenAttempt =
  | { readonly status: 'opened'; readonly session: RuntimeVerificationSession }
  | {
      readonly status: 'failed'
      readonly sessionId: number
      readonly error: unknown
      readonly residue: RuntimeVerificationOpenResidue
    }

export class RuntimeVerificationHost {
  private readonly activeSessions = new Map<number, string>()
  private readonly deliveryStates = new Map<
    number,
    { firstBatchDelivered: boolean; nextEventId: number }
  >()

  constructor(
    private readonly options: {
      readonly root: string
      readonly runtimeType: ManagedRuntimeType
      readonly providerConfig: RuntimeVerificationProviderConfig
      readonly allocateId: () => number
      readonly registry: RegistryPort
      readonly createScope: (sessionId: number) => Promise<RuntimeResourceScope>
      readonly workerFactory: (options: WorkerFactoryOptions) => Promise<CreatedWorker>
      readonly unregisterScope: (sessionId: number) => void
      readonly hasRegistrySession?: (sessionId: number) => boolean
      readonly hasWorkerOwnership?: (sessionId: number) => boolean
      readonly hasScope?: (sessionId: number) => boolean
      readonly workerPidFor?: (sessionId: number) => number | undefined
      readonly dispose?: () => Promise<void>
    },
  ) {}

  createCaseWorkspace(
    name: RuntimeVerificationScenarioName,
    num: number,
  ): RuntimeVerificationCaseWorkspace {
    const taskId = this.options.allocateId()
    const workdir = join(this.options.root, 'workdirs', `${taskId}-${name}-${num}`)
    mkdirSync(workdir, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: workdir })
    writeFileSync(join(workdir, '.gitkeep'), '')
    execFileSync('git', ['add', '.gitkeep'], { cwd: workdir })
    execFileSync(
      'git',
      [
        '-c',
        'user.name=BeeCodeAI Runtime Verification',
        '-c',
        'user.email=runtime-verification@beecodeai.local',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '--quiet',
        '-m',
        'Initialize runtime verification workspace',
      ],
      { cwd: workdir },
    )
    return { taskId, workdir, name, num }
  }

  async openSession(
    workspace: RuntimeVerificationCaseWorkspace,
    runtimeSessionId?: string,
  ): Promise<RuntimeVerificationSession> {
    const attempt = await this.openSessionAttempt(workspace, runtimeSessionId)
    if (attempt.status === 'failed') throw attempt.error
    return attempt.session
  }

  async openSessionAttempt(
    workspace: RuntimeVerificationCaseWorkspace,
    runtimeSessionId?: string,
  ): Promise<RuntimeVerificationOpenAttempt> {
    const sessionId = this.options.allocateId()
    const agentId = this.options.allocateId()
    return this.openSessionWithIdentity(workspace, sessionId, agentId, runtimeSessionId)
  }

  async restartSession(previous: RuntimeVerificationSession): Promise<RuntimeVerificationSession> {
    if (this.activeSessions.get(previous.sessionId) !== previous.workerInstanceId) {
      throw new Error(`cannot restart stale Worker instance ${previous.workerInstanceId}`)
    }
    this.activeSessions.delete(previous.sessionId)
    const attempt = await this.openSessionWithIdentity(
      {
        taskId: previous.taskId,
        workdir: previous.workdir,
        name: 'resume-contract',
        num: previous.num,
      },
      previous.sessionId,
      previous.agentId,
      previous.runtimeSessionId,
    )
    if (attempt.status === 'failed') throw attempt.error
    return attempt.session
  }

  private async openSessionWithIdentity(
    workspace: RuntimeVerificationCaseWorkspace,
    sessionId: number,
    agentId: number,
    runtimeSessionId?: string,
  ): Promise<RuntimeVerificationOpenAttempt> {
    this.options.registry.registerOpening(sessionId)
    let scope: RuntimeResourceScope | undefined
    let worker: CreatedWorker | undefined
    let published = false
    try {
      scope = await this.options.createScope(sessionId)
      worker = await this.options.workerFactory({
        scope,
        sessionId,
        taskId: workspace.taskId,
        agentId,
        workdir: workspace.workdir,
        providerEnv: this.options.providerConfig.env,
        modelProviderId: this.options.providerConfig.modelProviderId,
        runtimeSessionId,
        runtimeType: this.options.runtimeType,
      })
      this.options.registry.publishWorker({
        sessionId,
        taskId: workspace.taskId,
        agentId,
        runtimeType: this.options.runtimeType,
        handle: worker.handle,
        messageStorePath: worker.messageStorePath,
        workerInstanceId: worker.workerInstanceId,
      })
      published = true
      await worker.activate()
      this.activeSessions.set(sessionId, worker.workerInstanceId)
      return {
        status: 'opened',
        session: this.sessionHandle(sessionId, agentId, workspace, scope, worker),
      }
    } catch (error) {
      if (worker) await worker.abort().catch(() => undefined)
      if (published) this.options.registry.discardWorker(sessionId)
      else this.options.registry.discardOpening(sessionId)
      this.options.unregisterScope(sessionId)
      const messageStorePath =
        worker?.messageStorePath ??
        join(
          this.options.root,
          'tasks',
          String(workspace.taskId),
          'sessions',
          `${sessionId}.sqlite`,
        )
      return {
        status: 'failed',
        sessionId,
        error,
        residue: {
          registryEntry: this.options.hasRegistrySession?.(sessionId) ?? false,
          workerOwnership: this.options.hasWorkerOwnership?.(sessionId) ?? false,
          registeredScope: this.options.hasScope?.(sessionId) ?? false,
          scopeAlive: scope ? await scope.isAlive().catch(() => true) : false,
          writerLease: existsSync(`${messageStorePath}.writer-lease`),
        },
      }
    }
  }

  async dispose(): Promise<void> {
    const errors: unknown[] = []
    for (const sessionId of [...this.activeSessions.keys()]) {
      try {
        await this.options.registry.close(sessionId)
      } catch (error) {
        errors.push(error)
      }
      this.activeSessions.delete(sessionId)
    }
    try {
      await this.options.dispose?.()
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'verification host disposal failed')
  }

  private sessionHandle(
    sessionId: number,
    agentId: number,
    workspace: RuntimeVerificationCaseWorkspace,
    scope: RuntimeResourceScope,
    worker: CreatedWorker,
  ): RuntimeVerificationSession {
    const read = <T>(query: (reader: SessionMessageReader) => T): T => {
      const reader = new SessionMessageReader(sessionId, worker.messageStorePath)
      try {
        return query(reader)
      } finally {
        reader.close()
      }
    }
    return {
      sessionId,
      taskId: workspace.taskId,
      agentId,
      workdir: workspace.workdir,
      num: workspace.num,
      messageStorePath: worker.messageStorePath,
      runtimeSessionId: worker.handle.runtimeSessionId,
      workerInstanceId: worker.workerInstanceId,
      handle: worker.handle,
      scope,
      workerPid: this.options.workerPidFor?.(sessionId) ?? null,
      warnings: worker.warnings,
      prompt: (input) =>
        worker.handle.prompt({
          text: this.formatInput(sessionId, agentId, workspace, input.text),
        }),
      readMessages: () => read((reader) => reader.listAfter(0, reader.maxSeq())),
      readNormalized: () => read((reader) => reader.listNormalizedAfter(0)),
      close: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) return
        this.activeSessions.delete(sessionId)
        this.deliveryStates.delete(sessionId)
        await this.options.registry.close(sessionId)
      },
      abort: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) return
        this.activeSessions.delete(sessionId)
        this.deliveryStates.delete(sessionId)
        await worker.abort(true)
        this.options.registry.discardWorker(sessionId)
        this.options.unregisterScope(sessionId)
      },
      forceKill: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) return
        if (scope instanceof NoopResourceScope) {
          throw new Error(
            `Runtime fault injection unavailable: resource scope degraded (${scope.fallbackReason})`,
          )
        }
        await scope.kill()
        if (!(await scope.waitUntilEmpty(10_000))) {
          throw new Error(`Runtime process scope did not empty for session ${sessionId}`)
        }
      },
    }
  }

  private formatInput(
    sessionId: number,
    agentId: number,
    workspace: RuntimeVerificationCaseWorkspace,
    text: string,
  ): string {
    const state = this.deliveryStates.get(sessionId) ?? {
      firstBatchDelivered: false,
      nextEventId: 1,
    }
    this.deliveryStates.set(sessionId, state)
    const event: TaskEvent = {
      id: state.nextEventId++,
      taskId: workspace.taskId,
      authorId: null,
      authorType: 'human',
      authorTaskId: null,
      createdAt: Date.now(),
      type: 'comment',
      content: `[@Runtime verification agent](mention://agent/${agentId}) ${text}`,
    }
    if (state.firstBatchDelivered) {
      return formatBatch([event], agentId, true)
    }
    state.firstBatchDelivered = true
    return buildFirstPrompt(
      [event],
      agentId,
      {
        task: {
          id: workspace.taskId,
          title: `Runtime standard test: ${workspace.name}`,
          workflowStage: 'discussing',
          privilegedMode: false,
          isRecurring: false,
          agentIds: [agentId],
        },
      },
      true,
    )
  }
}

export async function startRuntimeVerificationHost(options: {
  readonly runtimeType: ManagedRuntimeType
  readonly providerConfig: RuntimeVerificationProviderConfig
}): Promise<RuntimeVerificationHost> {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-runtime-verification-'))
  const previousDataDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = root
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const guard = getResourceGuard()
  const workerPids = new Map<number, number>()
  const callbackServer = await startRuntimeVerificationCallbackServer(runtimeWorkerRegistry, {
    onAttach: ({ sessionId, pid }) => workerPids.set(sessionId, pid),
  })
  setRuntimeWorkerDaemonBaseUrl(callbackServer.baseUrl)
  const allocated = new Set<number>()
  const allocateId = () => {
    let id: number
    do id = randomInt(100_000_000, 900_000_000)
    while (allocated.has(id))
    allocated.add(id)
    return id
  }
  return new RuntimeVerificationHost({
    root,
    runtimeType: options.runtimeType,
    providerConfig: options.providerConfig,
    allocateId,
    registry: {
      registerOpening: (sessionId) => {
        registry.registerPlaceholder(sessionId)
        registry.attachTurnQueue(sessionId)
      },
      publishWorker: ({ handle, ...session }) => {
        registry.openWorkerSession({ ...session, runtimeSession: handle })
      },
      close: async (sessionId) => {
        await registry.close(sessionId)
      },
      discardOpening: (sessionId) => registry.discardOpeningSession(sessionId),
      discardWorker: (sessionId) => registry.discardWorkerSetupSession(sessionId),
    },
    createScope: (sessionId) => guard.createScope(sessionId),
    unregisterScope: (sessionId) => guard.unregisterScope(sessionId),
    hasRegistrySession: (sessionId) => registry.get(sessionId) !== undefined,
    hasWorkerOwnership: (sessionId) => runtimeWorkerRegistry.ownership(sessionId) !== undefined,
    hasScope: (sessionId) => guard.getScope(sessionId) !== undefined,
    workerPidFor: (sessionId) => workerPids.get(sessionId),
    workerFactory: (workerOptions) =>
      createRuntimeWorkerSession({
        ...workerOptions,
        registry,
        serverUrl: callbackServer.baseUrl,
        context: undefined,
        onScopeCleanup: (sessionId) => guard.unregisterScope(sessionId),
      }),
    dispose: async () => {
      await callbackServer.close()
      if (previousDataDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDataDir
      rmSync(root, { recursive: true, force: true })
    },
  })
}

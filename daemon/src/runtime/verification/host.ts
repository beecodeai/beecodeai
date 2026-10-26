import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  attachSessionToLocalModelGateway,
  createLocalModelGatewayService,
  getActiveLocalModelGateway,
  setActiveLocalModelGatewayService,
} from '../../local-model-gateway/service'
import type { PerformanceStore } from '../../model-performance/store'
import type { RuntimeResourceScope } from '../../resources/interface'
import { getResourceGuard } from '../../resources/resource-guard-singleton'
import { SessionMessageReader } from '../../session/message-store/sqlite-store'
import { SessionRegistry } from '../../session/registry'
import type { ManagedRuntimeType } from '../managed-runtime-manifest'
import {
  createRuntimeWorkerSession,
  setRuntimeWorkerDaemonBaseUrl,
} from '../worker/runtime-worker-factory'
import { runtimeWorkerRegistry } from '../worker/runtime-worker-registry'
import { RuntimeWorkerFaultInjectionUnavailableError } from '../worker/runtime-worker-supervisor'
import type { WorkerRuntimeSessionHandle } from '../worker/worker-runtime-session-handle'
import { startRuntimeVerificationCallbackServer } from './loopback-callback-server'
import type { RuntimeVerificationProviderConfig } from './provider-config'
import type { RuntimeVerificationScenarioName } from './report'

interface RegistryPort {
  registerOpening(
    sessionId: number,
    identity: { taskId: number; agentId: number; runtimeType: string },
  ): void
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

export class RuntimeVerificationFaultInjectionUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RuntimeVerificationFaultInjectionUnavailableError'
  }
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
  readonly modelApi?: 'anthropic.messages' | 'openai.chat' | 'openai.responses'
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
  private readonly gatewaySessions = new Set<number>()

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
      readonly faultInjector?: (sessionId: number, workerInstanceId: string) => Promise<void>
      readonly localGatewayStore?: () => PerformanceStore | null
      readonly dispose?: () => Promise<void>
    },
  ) {}

  /** 考卷 Provider 的原始 Base URL；open/resume 与实际接网关共用同一派生。 */
  private providerBaseUrl(): string | null {
    const config = this.options.providerConfig
    return config.modelApi === 'anthropic.messages'
      ? (config.env.ANTHROPIC_BASE_URL ?? null)
      : (config.env.OPENAI_BASE_URL ?? null)
  }

  /** 有 Base URL 时，本考卷会话会经本机网关（派生事实，不是开关）。 */
  get localGatewayApplicable(): boolean {
    return this.providerBaseUrl() !== null
  }

  /** 本次考卷针对的 managed Runtime 类型。 */
  get runtimeType(): ManagedRuntimeType {
    return this.options.runtimeType
  }

  /** 该 session 的 providerEnv 是否被改写为指向本机网关。 */
  localGatewayAttached(sessionId: number): boolean {
    return this.gatewaySessions.has(sessionId)
  }

  /** 该 session 在本机网关观测库里的记录数（未接网关/未启动返回 0）。 */
  localGatewayRecordCount(sessionId: number): number {
    const store = this.options.localGatewayStore?.()
    if (!store) return 0
    return store.list({ since: 0, until: Date.now() + 60_000, limit: 1000, sessionId }).total
  }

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
    this.options.registry.registerOpening(sessionId, {
      taskId: workspace.taskId,
      agentId,
      runtimeType: this.options.runtimeType,
    })
    let scope: RuntimeResourceScope | undefined
    let worker: CreatedWorker | undefined
    let gatewayToken: string | null = null
    let published = false
    try {
      scope = await this.options.createScope(sessionId)
      const providerConfig = this.options.providerConfig
      const originalBaseUrl = this.providerBaseUrl()
      const attached = await attachSessionToLocalModelGateway({
        providerEnv: providerConfig.env,
        originalBaseUrl,
        sessionId,
        taskId: workspace.taskId,
        agentId,
        runtimeType: this.options.runtimeType,
        providerId: providerConfig.modelProviderId ?? null,
        modelApi: providerConfig.modelApi ?? null,
        loginEnv: process.env,
      })
      gatewayToken = attached.token
      if (attached.token) this.gatewaySessions.add(sessionId)
      worker = await this.options.workerFactory({
        scope,
        sessionId,
        taskId: workspace.taskId,
        agentId,
        workdir: workspace.workdir,
        providerEnv: attached.providerEnv,
        modelApi: this.options.providerConfig.modelApi,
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
        session: this.sessionHandle(sessionId, agentId, workspace, scope, worker, gatewayToken),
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
          scopeAlive:
            scope && !('fallbackReason' in scope) ? await scope.isAlive().catch(() => true) : false,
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

  private unregisterGateway(token: string | null, sessionId: number): void {
    this.gatewaySessions.delete(sessionId)
    if (!token) return
    try {
      getActiveLocalModelGateway()?.unregisterSession(token)
    } catch {
      /* best-effort */
    }
  }

  private sessionHandle(
    sessionId: number,
    agentId: number,
    workspace: RuntimeVerificationCaseWorkspace,
    scope: RuntimeResourceScope,
    worker: CreatedWorker,
    gatewayToken: string | null,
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
      readMessages: () => read((reader) => reader.listAfter(0, reader.maxSeq())),
      readNormalized: () => read((reader) => reader.listNormalizedAfter(0)),
      close: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) return
        this.activeSessions.delete(sessionId)
        this.unregisterGateway(gatewayToken, sessionId)
        await this.options.registry.close(sessionId)
      },
      abort: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) return
        this.activeSessions.delete(sessionId)
        this.unregisterGateway(gatewayToken, sessionId)
        await worker.abort(true)
        this.options.registry.discardWorker(sessionId)
        this.options.unregisterScope(sessionId)
      },
      forceKill: async () => {
        if (this.activeSessions.get(sessionId) !== worker.workerInstanceId) {
          throw new RuntimeVerificationFaultInjectionUnavailableError(
            `Runtime fault injection unavailable for session ${sessionId}: Worker ownership changed`,
          )
        }
        if (this.options.faultInjector) {
          try {
            await this.options.faultInjector(sessionId, worker.workerInstanceId)
          } catch (cause) {
            if (!(cause instanceof RuntimeWorkerFaultInjectionUnavailableError)) throw cause
            throw new RuntimeVerificationFaultInjectionUnavailableError(
              `Runtime fault injection unavailable for session ${sessionId}: ${cause.message}`,
              { cause },
            )
          }
          return
        }

        // Compatibility for injected test hosts; production always supplies the
        // acceptance-only Worker fault injector above the resource scope layer.
        const fallback = scope as RuntimeResourceScope & { fallbackReason?: string }
        if (fallback.fallbackReason) {
          throw new RuntimeVerificationFaultInjectionUnavailableError(
            `Runtime fault injection unavailable: resource scope degraded (${fallback.fallbackReason})`,
          )
        }
        await scope.kill()
        if (!(await scope.waitUntilEmpty(10_000)))
          throw new Error(`Runtime process scope did not empty for session ${sessionId}`)
      },
    }
  }
}

export async function startRuntimeVerificationHost(options: {
  readonly runtimeType: ManagedRuntimeType
  readonly providerConfig: RuntimeVerificationProviderConfig
}): Promise<RuntimeVerificationHost> {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-runtime-verification-'))
  const previousDataDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = root
  // 考卷 host 也需要网关接缝：有 Base URL 的考卷在 open/resume 注册会话。
  const gatewayService = createLocalModelGatewayService()
  setActiveLocalModelGatewayService(gatewayService)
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
      registerOpening: (sessionId, identity) => {
        registry.registerPlaceholder(sessionId, identity)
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
    faultInjector: async (sessionId, workerInstanceId) => {
      await runtimeWorkerRegistry.terminateForAcceptance(sessionId, workerInstanceId)
    },
    localGatewayStore: () => gatewayService.getStore(),
    workerFactory: (workerOptions) =>
      createRuntimeWorkerSession({
        ...workerOptions,
        registry,
        serverUrl: callbackServer.baseUrl,
        computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        context: undefined,
        onScopeCleanup: (sessionId) => guard.unregisterScope(sessionId),
      }),
    dispose: async () => {
      await callbackServer.close()
      await gatewayService.stop().catch(() => undefined)
      setActiveLocalModelGatewayService(null)
      if (previousDataDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDataDir
      rmSync(root, { recursive: true, force: true })
    },
  })
}

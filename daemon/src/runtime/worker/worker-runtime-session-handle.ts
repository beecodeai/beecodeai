import type { ScopeCleanupOutcome } from '../../resources/interface'
import type {
  PromptResult,
  RuntimeContextUsageResult,
  RuntimeInput,
  RuntimeSessionCloseContext,
  RuntimeSessionHandle,
  SessionRuntimeInfo,
} from '../interface'
import type { WorkerControlPath } from './worker-http-client'

export type WorkerControlRequest = (path: WorkerControlPath, body?: unknown) => Promise<unknown>

/** Daemon-side control handle for a runtime that owns execution in a Worker process. */
export class WorkerRuntimeSessionHandle implements RuntimeSessionHandle {
  constructor(
    readonly runtimeSessionId: string,
    private readonly request: WorkerControlRequest,
    private readonly getCleanupOutcomeFromSupervisor?: () => ScopeCleanupOutcome | undefined,
  ) {}

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    return (await this.request('/api/worker/input', input)) as PromptResult
  }

  async interrupt(): Promise<void> {
    await this.request('/api/worker/interrupt')
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    return (await this.request('/api/worker/contextUsage')) as RuntimeContextUsageResult
  }

  async getRuntimeInfo(): Promise<SessionRuntimeInfo> {
    return (await this.request('/api/worker/runtimeInfo')) as SessionRuntimeInfo
  }

  async close(context?: RuntimeSessionCloseContext): Promise<void> {
    await this.request('/api/worker/close', context)
  }

  getCleanupOutcome(): ScopeCleanupOutcome | undefined {
    return this.getCleanupOutcomeFromSupervisor?.()
  }
}

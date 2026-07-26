import type { RuntimeResourceScope } from '../../resources/interface'

export interface WorkerChild {
  pid?: number
  kill(signal?: NodeJS.Signals | number): boolean
}

export interface PiWorkerSupervisorOptions {
  scope: Pick<RuntimeResourceScope, 'sessionId' | 'attachPid' | 'kill' | 'close'>
  spawn(): WorkerChild
}

/**
 * Owns the bootstrap process boundary for one Pi Worker.
 *
 * A worker may not execute Pi code until this class has attached its root PID to
 * the session scope. Any failure before that boundary is fail-closed.
 */
export class PiWorkerSupervisor {
  private child: WorkerChild | undefined

  constructor(private readonly options: PiWorkerSupervisorOptions) {}

  async spawnBootstrap(): Promise<WorkerChild> {
    let child: WorkerChild
    try {
      child = this.options.spawn()
    } catch (error) {
      await this.closeScope()
      throw error
    }
    this.child = child
    if (child.pid == null) {
      this.killBootstrap()
      await this.closeScope()
      throw new Error(`Pi worker spawned without a PID for session ${this.options.scope.sessionId}`)
    }

    try {
      await this.options.scope.attachPid(child.pid)
    } catch (cause) {
      this.killBootstrap()
      await this.closeScope()
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`attach worker pid=${child.pid} failed: ${message}`)
    }
    return child
  }

  private killBootstrap(): void {
    try {
      this.child?.kill('SIGKILL')
    } catch {
      // Scope cleanup is still required when the child has already exited.
    }
  }

  private async closeScope(): Promise<void> {
    try {
      await this.options.scope.kill()
    } finally {
      await this.options.scope.close()
    }
  }
}

import type { ChildProcess } from 'node:child_process'

// Keep ACP control calls below the daemon→Worker HTTP timeout so cleanup remains
// owned by the Worker rather than being preempted by Supervisor termination.
export const GOOSE_ACP_REQUEST_TIMEOUT_MS = 2_000
export const GOOSE_INTERRUPT_SETTLE_TIMEOUT_MS = 4_000
export const GOOSE_PROCESS_SIGNAL_GRACE_MS = 1_500

export class GooseRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Goose ACP ${operation} timed out after ${timeoutMs}ms`)
    this.name = 'GooseRequestTimeoutError'
  }
}

/** Bounds an ACP request without leaving a refed timeout behind after it settles. */
export async function withGooseTimeout<T>(
  request: Promise<T>,
  operation: string,
  timeoutMs = GOOSE_ACP_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new GooseRequestTimeoutError(operation, timeoutMs)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Graceful Goose process termination: SIGTERM → grace → SIGKILL → reap.
 * Idempotent: no-ops if the process has already exited (exitCode/signalCode set).
 * Destroys stdin to help ACP stream close cleanly.
 */
export async function terminateGooseProcess(
  proc: ChildProcess,
  timeoutMs = GOOSE_PROCESS_SIGNAL_GRACE_MS,
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode != null) return
  proc.stdin?.destroy()
  await signalAndWait(proc, 'SIGTERM', timeoutMs, false)
}

async function signalAndWait(
  proc: ChildProcess,
  signal: NodeJS.Signals,
  timeoutMs: number,
  escalated: boolean,
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode != null) return
  const exited = waitForProcessExit(proc, timeoutMs, signal)
  let delivered: boolean
  try {
    delivered = proc.kill(signal)
  } catch (error) {
    await exited.catch(() => undefined)
    throw error
  }
  if (!delivered) {
    await exited.catch(() => undefined)
    if (proc.exitCode !== null || proc.signalCode != null) return
    throw new Error(`failed to deliver ${signal} to Goose ACP process`)
  }
  try {
    await exited
  } catch (error) {
    if (escalated) throw error
    await signalAndWait(proc, 'SIGKILL', timeoutMs, true)
  }
}

function waitForProcessExit(
  proc: ChildProcess,
  timeoutMs: number,
  signal: NodeJS.Signals,
): Promise<void> {
  let cleanup = (): void => undefined
  const exited = new Promise<void>((resolve, reject) => {
    const done = (): void => {
      proc.off('exit', onExit)
      proc.off('error', onError)
    }
    cleanup = done
    const onExit = (): void => {
      done()
      resolve()
    }
    const onError = (error: Error): void => {
      done()
      reject(error)
    }
    proc.once('exit', onExit)
    proc.once('error', onError)
    if (proc.exitCode !== null || proc.signalCode != null) onExit()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    exited,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Goose ACP process did not exit after ${signal}`)),
        timeoutMs,
      )
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
    cleanup()
  })
}

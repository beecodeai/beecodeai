import type { ChildProcess } from 'node:child_process'

export const KIMI_ACP_REQUEST_TIMEOUT_MS = 2_000
/** Kimi CLI 冷启动实测约 1.7s；只给 session/new、session/resume 留余量，不拖慢取消。 */
export const KIMI_STARTUP_TIMEOUT_MS = 5_000
export const KIMI_INTERRUPT_SETTLE_TIMEOUT_MS = 4_000
export const KIMI_PROCESS_SIGNAL_GRACE_MS = 1_500

export class KimiRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Kimi ACP ${operation} timed out after ${timeoutMs}ms`)
    this.name = 'KimiRequestTimeoutError'
  }
}

export async function withKimiTimeout<T>(
  request: Promise<T>,
  operation: string,
  timeoutMs = KIMI_ACP_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new KimiRequestTimeoutError(operation, timeoutMs)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function terminateKimiProcess(
  proc: ChildProcess,
  timeoutMs = KIMI_PROCESS_SIGNAL_GRACE_MS,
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
    throw new Error(`failed to deliver ${signal} to Kimi ACP process`)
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
        () => reject(new Error(`Kimi ACP process did not exit after ${signal}`)),
        timeoutMs,
      )
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
    cleanup()
  })
}

import type { ChildProcess } from 'node:child_process'

/** 控制请求（session/new、set_config_option、session/close、cancel 等）的统一超时。 */
export const ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS = 5_000
/** 启动握手（initialize / session/new / resume）需要给冷启动留时间。 */
export const ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS = 20_000
/** 取消后等待最新 prompt 返回终态的预算。 */
export const ANTIGRAVITY_INTERRUPT_SETTLE_TIMEOUT_MS = 4_000
/** 进程终止时从 SIGTERM 到 SIGKILL 的宽限。 */
export const ANTIGRAVITY_PROCESS_SIGNAL_GRACE_MS = 1_500

export class AntigravityRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`Antigravity ACP ${operation} timed out after ${timeoutMs}ms`)
    this.name = 'AntigravityRequestTimeoutError'
  }
}

export async function withAntigravityTimeout<T>(
  request: Promise<T>,
  operation: string,
  timeoutMs = ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AntigravityRequestTimeoutError(operation, timeoutMs)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function signalAndWait(
  proc: ChildProcess,
  signal: NodeJS.Signals,
  timeoutMs: number,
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
  proc.kill(signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Antigravity ACP process did not exit after ${signal}`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    cleanup()
  }
}

export async function terminateAntigravityProcess(
  proc: ChildProcess,
  graceMs = ANTIGRAVITY_PROCESS_SIGNAL_GRACE_MS,
): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode != null) return
  try {
    await signalAndWait(proc, 'SIGTERM', graceMs)
  } catch {
    if (proc.exitCode !== null || proc.signalCode != null) return
    await signalAndWait(proc, 'SIGKILL', Math.max(graceMs, 1_000))
  }
}

export function waitForAntigravityExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode != null) {
      resolve(true)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onExit = (): void => {
      if (timer) clearTimeout(timer)
      resolve(true)
    }
    proc.once('exit', onExit)
    timer = setTimeout(() => {
      proc.off('exit', onExit)
      resolve(false)
    }, timeoutMs)
  })
}

import type { ChildProcess } from 'node:child_process'

/**
 * DSH 单次 ACP 请求的预算，prompt / cancel / shutdown 共用一个值（不为某个入口单独放宽）。
 * 取 3 秒的依据：按「插件发出已受理」的口径，已观测的判死现场最慢 2.83 秒，3 秒覆盖全部可救回的场景；
 * 同时仍落在 interrupt/close 的 5 秒外层截止之内（interrupt 最坏 3s + 4s 收口等待；
 * close 最坏 3s + 3s drain + 3s shutdown + 2s x2 信号宽限，由 worker 传输预算 16s 覆盖）。
 */
export const DEEPSEEK_HARNESS_REQUEST_TIMEOUT_MS = 3_000
export const DEEPSEEK_HARNESS_INITIALIZE_TIMEOUT_MS = 30_000
export const DEEPSEEK_HARNESS_INTERRUPT_SETTLE_TIMEOUT_MS = 4_000
/** Session load/create can touch durable storage; keep it well above the per-request control timeout. */
export const DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS = 30_000
export const DEEPSEEK_HARNESS_PROCESS_SIGNAL_GRACE_MS = 2_000

export class DeepSeekHarnessRequestTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number) {
    super(`DeepSeek Harness ${operation} 超时（${timeoutMs}ms）`)
    this.name = 'DeepSeekHarnessRequestTimeoutError'
  }
}

export async function withDeepSeekHarnessTimeout<T>(
  promise: Promise<T>,
  operation: string,
  timeoutMs = DEEPSEEK_HARNESS_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new DeepSeekHarnessRequestTimeoutError(operation, timeoutMs)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function withDeepSeekHarnessInitializeTimeout<T>(promise: Promise<T>): Promise<T> {
  return withDeepSeekHarnessTimeout(promise, 'initialize', DEEPSEEK_HARNESS_INITIALIZE_TIMEOUT_MS)
}

export async function terminateDeepSeekHarnessProcess(
  proc: ChildProcess,
  signalGraceMs = DEEPSEEK_HARNESS_PROCESS_SIGNAL_GRACE_MS,
): Promise<void> {
  if (proc.exitCode != null || proc.signalCode != null) return
  proc.stdin?.destroy()
  if (!proc.kill('SIGTERM')) {
    throw new Error('向 DeepSeek Harness 进程发送 SIGTERM 失败')
  }
  if (await waitForExit(proc, signalGraceMs)) return
  if (!proc.kill('SIGKILL')) {
    throw new Error('向 DeepSeek Harness 进程发送 SIGKILL 失败')
  }
  if (!(await waitForExit(proc, signalGraceMs))) {
    throw new Error('DeepSeek Harness 进程在 SIGKILL 后仍未退出')
  }
}

function waitForExit(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode != null || proc.signalCode != null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer)
      proc.off('exit', onExit)
      proc.off('error', onExit)
      resolve(exited)
    }
    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    proc.once('exit', onExit)
    proc.once('error', onExit)
  })
}

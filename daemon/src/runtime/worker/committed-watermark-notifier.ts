export interface CommittedWatermarkNotifierOptions {
  send(committedThrough: number): Promise<void>
  retryDelaysMs?: readonly number[]
  onError?(error: unknown): void | Promise<void>
}

export interface CommittedWatermarkCallbackError extends Error {
  readonly code?: string
  readonly retryable?: boolean
}

/**
 * Fixed coalescing window for Worker → Daemon commit notifications. The watermark
 * is monotonic, so a burst may collapse into one send; a fixed value keeps dev and
 * production behaviour identical.
 */
const COMMIT_NOTIFY_COALESCE_MS = 1_000

/** Serial, monotonic Worker → Daemon commit notification with finite retry. */
export class CommittedWatermarkNotifier {
  private highestRequested = 0
  private notifiedThrough = 0
  private draining: Promise<void> | undefined
  private readonly retryDelaysMs: readonly number[]

  constructor(private readonly options: CommittedWatermarkNotifierOptions) {
    this.retryDelaysMs = options.retryDelaysMs ?? [100, 500, 1_000]
  }

  async notify(committedThrough: number): Promise<void> {
    if (!Number.isSafeInteger(committedThrough) || committedThrough < 0) {
      throw new Error(`invalid committed watermark: ${committedThrough}`)
    }
    this.highestRequested = Math.max(this.highestRequested, committedThrough)
    if (this.notifiedThrough >= committedThrough) return
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = undefined
      })
    }
    await this.draining
  }

  private async drain(): Promise<void> {
    while (this.notifiedThrough < this.highestRequested) {
      // Wait one window so higher watermarks arriving in the burst collapse into a
      // single send. Committed messages are already durable locally; this only
      // delays Daemon projection.
      await this.delay(COMMIT_NOTIFY_COALESCE_MS)
      const target = this.highestRequested
      try {
        await this.sendWithRetry(target)
      } catch (error) {
        try {
          await this.options.onError?.(error)
        } catch (loggingError) {
          console.error('committed watermark notification error logger failed', loggingError)
        }
        if (this.highestRequested > target) continue
        return
      }
      this.notifiedThrough = target
    }
  }

  private async sendWithRetry(target: number): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
      if (attempt > 0) await this.delay(this.retryDelaysMs[attempt - 1])
      try {
        await this.options.send(target)
        return
      } catch (error) {
        lastError = error
        if (isNonRetryable(error)) break
      }
    }
    throw lastError
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

function isNonRetryable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === false
  )
}

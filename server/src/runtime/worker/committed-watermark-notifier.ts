export interface CommittedWatermarkNotifierOptions {
  send(committedThrough: number): Promise<void>
  retryDelaysMs?: readonly number[]
  onFatal?(error: unknown): void | Promise<void>
}

/** Serial, monotonic Worker → Daemon commit notification with finite retry. */
export class CommittedWatermarkNotifier {
  private highestRequested = 0
  private notifiedThrough = 0
  private draining: Promise<void> | undefined
  private fatalError: unknown
  private readonly retryDelaysMs: readonly number[]

  constructor(private readonly options: CommittedWatermarkNotifierOptions) {
    this.retryDelaysMs = options.retryDelaysMs ?? [100, 500, 1_000]
  }

  async notify(committedThrough: number): Promise<void> {
    if (!Number.isSafeInteger(committedThrough) || committedThrough < 0) {
      throw new Error(`invalid committed watermark: ${committedThrough}`)
    }
    if (this.fatalError !== undefined) throw this.fatalError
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
      const target = this.highestRequested
      try {
        await this.sendWithRetry(target)
      } catch (error) {
        this.fatalError = error
        await this.options.onFatal?.(error)
        throw error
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
      }
    }
    throw lastError
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

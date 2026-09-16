/**
 * InputInbox — 有界异步队列，为 StreamingSession 族提供 push→pull 桥接。
 *
 * push(): 往 inbox 写入一条消息，满则 await（防御性背压）。
 * asyncIterator: 暴露为 AsyncIterable 喂给 SDK 的 streamInput()。
 * close(): 关闭 inbox → iterator return → streamInput 自然退出 → endInput() → stdin EOF → CLI 进程干净退出。
 *

 */

/** 队列条目：`inputId` 用于消费回执配对，`message` 是该 Runtime 的原生输入。 */
export interface QueuedInput<T> {
  readonly inputId: string
  readonly message: T
}

export class InputInbox<T> {
  private queue: T[] = []
  private pullWaiter: ((r: IteratorResult<T>) => void) | null = null
  private pushWaiters: Array<() => void> = []
  private closed = false
  private readonly cap: number
  constructor(cap = 64) {
    this.cap = cap
  }

  /** 写入一条消息。满则 await 直到有空间（防御性背压）。返回是否已接收。 */
  async push(item: T): Promise<boolean> {
    while (this.queue.length >= this.cap && !this.closed) {
      await new Promise<void>((r) => {
        this.pushWaiters.push(r)
      })
    }
    if (this.closed) return false

    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: item, done: false })
    } else {
      this.queue.push(item)
    }
    return true
  }

  /** 关闭 inbox。push 侧 waiting 全部释放，iterator 收到 done。 */
  close(): void {
    this.closed = true
    this.pullWaiter?.({ value: undefined as never, done: true })
    this.pullWaiter = null
    for (const r of this.pushWaiters) r()
    this.pushWaiters = []
  }

  /** AsyncIterable 接口——喂给 SDK 的 streamInput()。 */
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.queue.length > 0) {
        const item = this.queue.shift()!
        this.pushWaiters.shift()?.()
        yield item
        continue
      }
      if (this.closed) return

      const result = await new Promise<IteratorResult<T>>((r) => {
        this.pullWaiter = r
      })
      if (result.done) return
      yield result.value
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  get size(): number {
    return this.queue.length
  }
}

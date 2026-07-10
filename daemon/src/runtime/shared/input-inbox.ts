/**
 * InputInbox — 有界异步队列，为 StreamingSession 族提供 push→pull 桥接。
 *
 * push(): 往 inbox 写入一条消息，满则 await（防御性背压）。
 * asyncIterator: 暴露为 AsyncIterable 喂给 SDK 的 streamInput()。
 * close(): 关闭 inbox → iterator return → streamInput 自然退出 → endInput() → stdin EOF → CLI 进程干净退出。
 *
 * 设计要点：
 * - iterator 在 close() 前永不 return——保证 streamInput 全程运行、stdin 全程打开（mid-turn 注入的关键）
 * - close() 一次性释放 push 侧等待者和 pull 侧等待者
 * - cap 是防御性上限（人类评论低频，几乎不会触顶）
 */

export class InputInbox<T> {
  private queue: T[] = []
  private pullWaiter: ((r: IteratorResult<T>) => void) | null = null
  private pushWaiters: Array<() => void> = []
  private closed = false
  private readonly cap: number

  constructor(cap = 64) {
    this.cap = cap
  }

  /** 写入一条消息。满则 await 直到有空间（防御性背压）。 */
  async push(item: T): Promise<void> {
    while (this.queue.length >= this.cap && !this.closed) {
      await new Promise<void>((r) => {
        this.pushWaiters.push(r)
      })
    }
    if (this.closed) return

    if (this.pullWaiter) {
      const w = this.pullWaiter
      this.pullWaiter = null
      w({ value: item, done: false })
    } else {
      this.queue.push(item)
    }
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

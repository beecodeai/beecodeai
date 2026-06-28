/**
 * EventQueue — Push/Pull 桥接器
 *
 * 将 push 模式的事件回调桥接为 pull 模式的 AsyncIterable。
 * 用于 app-server 通知回调 → messages() async generator 的流式消费。
 */

export interface TurnEvent {
  method: string
  params: Record<string, unknown>
}

export class EventQueue<T extends TurnEvent> {
  private items: T[] = []
  private resolvers: Array<(value: IteratorResult<T>) => void> = []
  private _done = false
  private _error: Error | null = null

  push(item: T): void {
    if (this._done) return
    // 有等待者 → 直接交付，不进 items（避免重复消费）
    const resolver = this.resolvers.shift()
    if (resolver) {
      resolver({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    this._done = true
    for (const r of this.resolvers) {
      r({ value: undefined as unknown as T, done: true })
    }
    this.resolvers = []
  }

  error(err: Error): void {
    this._error = err
    this._done = true
    for (const r of this.resolvers) {
      r({ value: undefined as unknown as T, done: true })
    }
    this.resolvers = []
  }

  get errorValue(): Error | null {
    return this._error
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return { value: this.items.shift()!, done: false }
    }
    if (this._done) {
      return { value: undefined as unknown as T, done: true }
    }
    return new Promise((resolve) => {
      this.resolvers.push(resolve)
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() }
  }
}

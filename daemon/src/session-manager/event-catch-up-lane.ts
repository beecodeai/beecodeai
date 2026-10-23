export interface CatchUpEvent {
  id: number
  taskId: number
}

export interface CatchUpPage<Event extends CatchUpEvent> {
  items: Event[]
  /** Server 声明的已读位置；Daemon 只把它当声明校验，翻页游标始终用本批实际末条 */
  readThroughEventId: number
  hasMore: boolean
}

export interface EventCatchUpLaneOptions<Event extends CatchUpEvent> {
  sessionId: number
  taskId: number
  persistedCursor(): number
  fetchPage(afterEventId: number): Promise<CatchUpPage<Event>>
  admitBatch(
    events: Event[],
    isCurrent: () => boolean,
    openingHighWaterMark: number,
    signal: AbortSignal,
  ): Promise<void>
  initialAdmittedEventIds?: Iterable<number>
  sleep?(delayMs: number): Promise<void>
  now?(): number
  onError?(error: unknown): void
  /** 终态错误（如鉴权 401/403）：不再重试并关闭本 lane，避免撤权后继续消费。 */
  isTerminalError?(error: unknown): boolean
  onPage?(page: CatchUpPage<Event>): void
  retryWindowMs?: number
}

const RETRY_DELAYS_MS = [100, 1_000, 5_000, 15_000, 30_000] as const

function safeNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} must be a non-negative safe integer`)
}

/** Serializes fail-closed catch-up and admission for one Session. */
export class EventCatchUpLane<Event extends CatchUpEvent> {
  private readonly sessionId: number
  private readonly taskId: number
  private readonly persistedCursor: () => number
  private readonly fetchPage: (afterEventId: number) => Promise<CatchUpPage<Event>>
  private readonly admitBatch: (
    events: Event[],
    isCurrent: () => boolean,
    openingHighWaterMark: number,
    signal: AbortSignal,
  ) => Promise<void>
  private readonly sleep: (delayMs: number) => Promise<void>
  private readonly now: () => number
  private readonly onError: (error: unknown) => void
  private readonly isTerminalError: (error: unknown) => boolean
  private readonly onPage: (page: CatchUpPage<Event>) => void
  private readonly retryWindowMs: number
  private readonly admittedIds: Set<number>
  private readonly closeController = new AbortController()
  private openingHighWaterMark: number | null = null
  private running: Promise<void> | null = null
  private dirty = false
  private closed = false
  private lastError: unknown = null

  constructor(options: EventCatchUpLaneOptions<Event>) {
    this.sessionId = options.sessionId
    this.taskId = options.taskId
    this.persistedCursor = options.persistedCursor
    this.fetchPage = options.fetchPage
    this.admitBatch = options.admitBatch
    this.admittedIds = new Set(options.initialAdmittedEventIds)
    this.sleep =
      options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)))
    this.now = options.now ?? Date.now
    this.onError = options.onError ?? (() => undefined)
    this.isTerminalError = options.isTerminalError ?? (() => false)
    this.onPage = options.onPage ?? (() => undefined)
    this.retryWindowMs = options.retryWindowMs ?? 5 * 60_000
  }

  get maxUncommittedEventId(): number {
    let max = 0
    for (const id of this.admittedIds) max = Math.max(max, id)
    return max
  }

  get error(): unknown {
    return this.lastError
  }

  committed(committedThrough: number): void {
    safeNonNegativeInteger(committedThrough, 'committed event ID')
    const persisted = this.persistedCursor()
    safeNonNegativeInteger(persisted, 'persisted cursor')
    if (committedThrough > persisted) throw new Error('committed event ID exceeds persisted cursor')
    for (const id of this.admittedIds) {
      if (id <= committedThrough) this.admittedIds.delete(id)
    }
    this.wake()
  }

  wake(): void {
    if (this.closed) return
    this.dirty = true
    if (this.running) return
    const running = this.run()
    this.running = running
    void running
      .finally(() => {
        if (this.running === running) this.running = null
      })
      .catch(() => undefined)
  }

  close(): void {
    this.closed = true
    this.dirty = false
    this.closeController.abort()
  }

  waitForIdle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  /**
   * 主动追平到通道跑空；用于 turn 终态后的回复提醒判定。
   *
   * 返回 'ok' 才算成功：截止前跑空、期间无错误、且没有新的唤醒被吞。
   * 'timeout' / 'error' / 'closed' 都是放弃本次判定，不关闭 lane、不改重试行为。
   */
  async drainUntilIdle(deadlineMs: number): Promise<'ok' | 'closed' | 'error' | 'timeout'> {
    const deadlineAt = this.now() + deadlineMs
    while (!this.closed) {
      this.wake()
      const remaining = deadlineAt - this.now()
      if (remaining <= 0) return 'timeout'
      // 一次 run 可能排进 5 分钟重试窗口，必须在截止线上真竞速。
      if (!(await this.raceWithTimeout(this.waitForIdle(), remaining))) return 'timeout'
      if (this.closed) return 'closed'
      if (this.lastError !== null) return 'error'
      // wake() 落在 run 退出窗口时 dirty 会留下但没人跑：循环到真正空闲。
      if (!this.running && !this.dirty) return 'ok'
    }
    return 'closed'
  }

  private raceWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    return Promise.race([promise.then(() => true), timeout]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  private async run(): Promise<void> {
    while (!this.closed && this.dirty) {
      this.dirty = false
      await this.runRetryWindow()
    }
  }

  private async runRetryWindow(): Promise<void> {
    const startedAt = this.now()
    let retryIndex = 0
    while (!this.closed) {
      try {
        await this.catchUpRound()
        this.lastError = null
        return
      } catch (error) {
        if (this.closed) return
        this.lastError = error
        this.onError(error)
        // 鉴权类终态错误：撤权/停用后停止消费，不进入重试窗口。
        if (this.isTerminalError(error)) {
          this.close()
          return
        }
        const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)]
        if (this.now() - startedAt + delay >= this.retryWindowMs) return
        retryIndex += 1
        if (!(await this.waitForRetry(delay))) return
      }
    }
  }

  private async waitForRetry(delayMs: number): Promise<boolean> {
    if (this.closed) return false
    const signal = this.closeController.signal
    return new Promise<boolean>((resolve, reject) => {
      const onClose = () => finish(false)
      const finish = (result: boolean) => {
        signal.removeEventListener('abort', onClose)
        resolve(result)
      }
      signal.addEventListener('abort', onClose, { once: true })
      void this.sleep(delayMs).then(() => finish(true), reject)
    })
  }

  private async catchUpRound(): Promise<void> {
    const persisted = this.persistedCursor()
    safeNonNegativeInteger(persisted, 'persisted cursor')
    let fetchCursor = Math.max(persisted, this.maxUncommittedEventId)
    let needsConfirmation = true
    const openingEvents: Event[] = []
    const openingSeen = new Set<number>()
    const isOpeningRound = this.openingHighWaterMark === null

    while (!this.closed && needsConfirmation) {
      const page = await this.fetchPage(fetchCursor)
      if (this.closed) return
      this.validatePage(page, fetchCursor, isOpeningRound ? openingSeen : undefined)
      this.onPage(page)
      const currentPersisted = this.persistedCursor()
      const candidates = page.items.filter(
        (event) => event.id > currentPersisted && !this.admittedIds.has(event.id),
      )
      if (isOpeningRound) {
        // opening 轮累积全部候选，拉到本轮尽头后一次性 admit——
        // 裁剪选择器需要完整历史才能做全局排序；跨页 overlap 先按 id 去重
        for (const event of candidates) {
          if (openingSeen.has(event.id)) continue
          openingSeen.add(event.id)
          openingEvents.push(event)
        }
      } else if (candidates.length > 0) {
        await this.admitBatch(
          candidates,
          () => !this.closed,
          this.openingHighWaterMark!,
          this.closeController.signal,
        )
        if (this.closed) return
        for (const event of candidates) this.admittedIds.add(event.id)
      }
      // 翻页游标永远用本批实际末条：对返回错误水位声明的旧 Server 也保持正确
      const previousCursor = fetchCursor
      fetchCursor = page.items.at(-1)?.id ?? fetchCursor
      // 拉到没有数据为止：只认本页实际数据，不依赖 hasMore 声明；
      // 游标不再前进也视为尽头，防异常 Server 重复返回同一页造成无限拉取
      needsConfirmation = page.items.length > 0 && fetchCursor > previousCursor
    }

    if (isOpeningRound && !this.closed) {
      if (openingEvents.length > 0) {
        await this.admitBatch(
          openingEvents,
          () => !this.closed,
          fetchCursor,
          this.closeController.signal,
        )
        if (this.closed) return
        for (const event of openingEvents) this.admittedIds.add(event.id)
      }
      // admit 成功后才固化 opening watermark（本轮最高已读）；失败保持未定，
      // 重试轮仍按 opening 全局选择处理，不会把历史降级成 live 全量投递
      this.openingHighWaterMark = fetchCursor
    }
  }

  private validatePage(
    page: CatchUpPage<Event>,
    afterEventId: number,
    openingSeen?: ReadonlySet<number>,
  ): void {
    safeNonNegativeInteger(page.readThroughEventId, 'read-through event ID')
    if (page.readThroughEventId < afterEventId)
      throw new Error('read-through event ID moved backwards')

    const persisted = this.persistedCursor()
    let previous = 0
    for (const event of page.items) {
      safeNonNegativeInteger(event.id, 'event ID')
      if (event.id <= previous) throw new Error('event IDs must be strictly increasing')
      if (event.id > page.readThroughEventId)
        throw new Error('event ID exceeds read-through event ID')
      // opening 轮的 admit 延迟到整轮结束，overlap 页里 ≤ 游标的事件可能已累积待 admit——
      // 它们属于已见集合，不构成 unseen 异常
      if (
        event.id <= afterEventId &&
        event.id > persisted &&
        !this.admittedIds.has(event.id) &&
        !openingSeen?.has(event.id)
      )
        throw new Error('unseen event is not after requested cursor')
      if (event.taskId !== this.taskId)
        throw new Error(`event does not belong to Session ${this.sessionId}`)
      previous = event.id
    }
  }
}

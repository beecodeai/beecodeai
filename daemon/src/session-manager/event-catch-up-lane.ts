export interface CatchUpEvent {
  id: number
  taskId: number
}

export interface CatchUpPage<Event extends CatchUpEvent> {
  items: Event[]
  pageThroughEventId?: number
  scanHighWaterMark?: number
  /** @deprecated test/fixture compatibility; server responses use split cursors. */
  readThroughEventId?: number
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
    let openingAdmitted = false

    while (!this.closed && needsConfirmation) {
      const page = await this.fetchPage(fetchCursor)
      if (this.closed) return
      this.validatePage(page, fetchCursor)
      const pageThroughEventId = page.pageThroughEventId ?? page.readThroughEventId
      const scanHighWaterMark = page.scanHighWaterMark ?? pageThroughEventId
      if (pageThroughEventId === undefined || scanHighWaterMark === undefined)
        throw new Error('catch-up page is missing split cursors')
      if (this.openingHighWaterMark === null) {
        this.openingHighWaterMark = scanHighWaterMark
      }
      this.onPage(page)
      const currentPersisted = this.persistedCursor()
      const candidates = page.items.filter(
        (event) => event.id > currentPersisted && !this.admittedIds.has(event.id),
      )
      if (!openingAdmitted) {
        openingEvents.push(...candidates.filter((event) => event.id <= this.openingHighWaterMark!))
        if (pageThroughEventId >= this.openingHighWaterMark!) {
          if (openingEvents.length > 0) {
            await this.admitBatch(
              openingEvents,
              () => !this.closed,
              this.openingHighWaterMark,
              this.closeController.signal,
            )
            if (this.closed) return
            for (const event of openingEvents) this.admittedIds.add(event.id)
          }
          openingAdmitted = true
        }
      } else if (candidates.length > 0) {
        await this.admitBatch(
          candidates,
          () => !this.closed,
          this.openingHighWaterMark,
          this.closeController.signal,
        )
        if (this.closed) return
        for (const event of candidates) this.admittedIds.add(event.id)
      }

      const previousCursor = fetchCursor
      fetchCursor = pageThroughEventId
      needsConfirmation = page.hasMore || page.items.length > 0 || fetchCursor > previousCursor
    }
  }

  private validatePage(page: CatchUpPage<Event>, afterEventId: number): void {
    const pageThroughEventId = page.pageThroughEventId ?? page.readThroughEventId
    const scanHighWaterMark = page.scanHighWaterMark ?? pageThroughEventId
    if (pageThroughEventId === undefined || scanHighWaterMark === undefined)
      throw new Error('catch-up page is missing split cursors')
    safeNonNegativeInteger(pageThroughEventId, 'page-through event ID')
    safeNonNegativeInteger(scanHighWaterMark, 'scan high-water mark')
    if (pageThroughEventId < afterEventId) throw new Error('page-through event ID moved backwards')
    if (scanHighWaterMark < pageThroughEventId)
      throw new Error('scan high-water mark is before page-through event ID')
    if (page.hasMore && pageThroughEventId === afterEventId)
      throw new Error('hasMore page did not advance page-through event ID')

    const persisted = this.persistedCursor()
    let previous = 0
    for (const event of page.items) {
      safeNonNegativeInteger(event.id, 'event ID')
      if (event.id <= previous) throw new Error('event IDs must be strictly increasing')
      if (event.id > pageThroughEventId) throw new Error('event ID exceeds page-through event ID')
      if (event.id <= afterEventId && event.id > persisted && !this.admittedIds.has(event.id))
        throw new Error('unseen event is not after requested cursor')
      if (event.taskId !== this.taskId)
        throw new Error(`event does not belong to Session ${this.sessionId}`)
      previous = event.id
    }
  }
}

export interface CatchUpEvent {
  id: number
  taskId: number
}

export interface CatchUpPage<Event extends CatchUpEvent> {
  items: Event[]
  readThroughEventId: number
  hasMore: boolean
}

export interface EventCatchUpLaneOptions<Event extends CatchUpEvent> {
  sessionId: number
  taskId: number
  persistedCursor(): number
  fetchPage(afterEventId: number): Promise<CatchUpPage<Event>>
  admitBatch(events: Event[], isCurrent: () => boolean, openingHighWaterMark: number): Promise<void>
  initialAdmittedEventIds?: Iterable<number>
  sleep?(delayMs: number): Promise<void>
  onError?(error: unknown): void
  onPage?(page: CatchUpPage<Event>): void
  retryDelayMs?: number
}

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
  ) => Promise<void>
  private readonly sleep: (delayMs: number) => Promise<void>
  private readonly onError: (error: unknown) => void
  private readonly onPage: (page: CatchUpPage<Event>) => void
  private readonly retryDelayMs: number
  private readonly admittedIds: Set<number>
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
    this.onError = options.onError ?? (() => undefined)
    this.onPage = options.onPage ?? (() => undefined)
    this.retryDelayMs = options.retryDelayMs ?? 250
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
  }

  waitForIdle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  private async run(): Promise<void> {
    while (!this.closed && this.dirty) {
      this.dirty = false
      try {
        await this.catchUpRound()
        this.lastError = null
      } catch (error) {
        this.lastError = error
        this.onError(error)
        this.dirty = true
        await this.sleep(this.retryDelayMs)
      }
    }
  }

  private async catchUpRound(): Promise<void> {
    const persisted = this.persistedCursor()
    safeNonNegativeInteger(persisted, 'persisted cursor')
    let fetchCursor = Math.max(persisted, this.maxUncommittedEventId)
    let needsConfirmation = true

    while (!this.closed && needsConfirmation) {
      const page = await this.fetchPage(fetchCursor)
      if (this.closed) return
      this.validatePage(page, fetchCursor)
      if (this.openingHighWaterMark === null) {
        this.openingHighWaterMark = page.readThroughEventId
      }
      this.onPage(page)
      const currentPersisted = this.persistedCursor()
      const candidates = page.items.filter(
        (event) => event.id > currentPersisted && !this.admittedIds.has(event.id),
      )
      if (candidates.length > 0) {
        await this.admitBatch(candidates, () => !this.closed, this.openingHighWaterMark)
        if (this.closed) return
        for (const event of candidates) this.admittedIds.add(event.id)
      }

      const previousCursor = fetchCursor
      fetchCursor = page.readThroughEventId
      needsConfirmation = page.hasMore || page.items.length > 0 || fetchCursor > previousCursor
    }
  }

  private validatePage(page: CatchUpPage<Event>, afterEventId: number): void {
    safeNonNegativeInteger(page.readThroughEventId, 'read-through event ID')
    if (page.readThroughEventId < afterEventId)
      throw new Error('read-through event ID moved backwards')
    if (page.hasMore && page.readThroughEventId === afterEventId)
      throw new Error('hasMore page did not advance read-through event ID')

    const persisted = this.persistedCursor()
    let previous = 0
    for (const event of page.items) {
      safeNonNegativeInteger(event.id, 'event ID')
      if (event.id <= previous) throw new Error('event IDs must be strictly increasing')
      if (event.id > page.readThroughEventId)
        throw new Error('event ID exceeds read-through event ID')
      if (event.id <= afterEventId && event.id > persisted && !this.admittedIds.has(event.id))
        throw new Error('unseen event is not after requested cursor')
      if (event.taskId !== this.taskId)
        throw new Error(`event does not belong to Session ${this.sessionId}`)
      previous = event.id
    }
  }
}

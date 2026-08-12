export interface CatchUpEvent {
  id: number
  task_id: string
}

export interface CatchUpPage<Event extends CatchUpEvent> {
  events: Event[]
  read_through_event_id: number
  has_more: boolean
}

export interface EventCatchUpLaneOptions<Event extends CatchUpEvent> {
  sessionId: string
  taskId: string
  persistedCursor(): number
  fetchPage(afterEventId: number): Promise<CatchUpPage<Event>>
  admitBatch(events: Event[]): Promise<void>
}

function safeNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} must be a non-negative safe integer`)
}

/**
 * Serializes catch-up and admission for one Session.
 *
 * The durable cursor remains owned by the checkpoint repository. This lane only retains IDs that
 * have been admitted in the current process but are not known to be durably committed yet.
 */
export class EventCatchUpLane<Event extends CatchUpEvent> {
  private readonly sessionId: string
  private readonly taskId: string
  private readonly persistedCursor: () => number
  private readonly fetchPage: (afterEventId: number) => Promise<CatchUpPage<Event>>
  private readonly admitBatch: (events: Event[]) => Promise<void>
  private readonly admittedIds = new Set<number>()
  private running: Promise<void> | null = null
  private dirty = false

  constructor(options: EventCatchUpLaneOptions<Event>) {
    this.sessionId = options.sessionId
    this.taskId = options.taskId
    this.persistedCursor = options.persistedCursor
    this.fetchPage = options.fetchPage
    this.admitBatch = options.admitBatch
  }

  get maxUncommittedEventId(): number {
    let max = 0
    for (const id of this.admittedIds) max = Math.max(max, id)
    return max
  }

  wake(): void {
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

  waitForIdle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  private async run(): Promise<void> {
    while (this.dirty) {
      this.dirty = false
      await this.catchUpRound()
    }
  }

  private async catchUpRound(): Promise<void> {
    const persisted = this.persistedCursor()
    safeNonNegativeInteger(persisted, 'persisted cursor')
    let fetchCursor = Math.max(persisted, this.maxUncommittedEventId)
    let needsConfirmation = true

    while (needsConfirmation) {
      const page = await this.fetchPage(fetchCursor)
      this.validatePage(page, fetchCursor)
      const candidates = page.events.filter(
        (event) => event.id > this.persistedCursor() && !this.admittedIds.has(event.id),
      )
      if (candidates.length > 0) {
        await this.admitBatch(candidates)
        for (const event of candidates) this.admittedIds.add(event.id)
      }

      const previousCursor = fetchCursor
      fetchCursor = page.read_through_event_id
      needsConfirmation = page.has_more || page.events.length > 0 || fetchCursor > previousCursor
    }
  }

  private validatePage(page: CatchUpPage<Event>, afterEventId: number): void {
    safeNonNegativeInteger(page.read_through_event_id, 'read-through event ID')
    if (page.read_through_event_id < afterEventId)
      throw new Error('read-through event ID moved backwards')
    if (page.has_more && page.read_through_event_id === afterEventId)
      throw new Error('has_more page did not advance read-through event ID')

    let previous = 0
    for (const event of page.events) {
      safeNonNegativeInteger(event.id, 'event ID')
      if (event.id <= previous) throw new Error('event IDs must be strictly increasing')
      if (event.id > page.read_through_event_id)
        throw new Error('event ID exceeds read-through event ID')
      if (event.task_id !== this.taskId)
        throw new Error(`event does not belong to Session ${this.sessionId}`)
      previous = event.id
    }
  }
}

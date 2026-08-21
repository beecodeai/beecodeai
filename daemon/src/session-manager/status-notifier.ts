export type ObservedSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'ended'
  | 'failed'

export interface StatusAcknowledgement {
  status: 'acknowledged'
  sessionId: number
  observedStatus: ObservedSessionStatus
}

interface NotificationState {
  revision: number
  acknowledgedRevision: number
  status: ObservedSessionStatus
  running: Promise<void> | null
}

export interface StatusNotifierOptions {
  send(sessionId: number): Promise<StatusAcknowledgement>
  sleep(ms: number): Promise<void>
  random?: () => number
  baseDelayMs?: number
  maxDelayMs?: number
  onAcknowledged?: (
    sessionId: number,
    observedStatus: ObservedSessionStatus,
  ) => void | Promise<void>
}

export class StatusNotifier {
  private readonly states = new Map<number, NotificationState>()
  private readonly send: StatusNotifierOptions['send']
  private readonly sleep: StatusNotifierOptions['sleep']
  private readonly random: () => number
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly onAcknowledged: NonNullable<StatusNotifierOptions['onAcknowledged']>

  constructor(options: StatusNotifierOptions) {
    this.send = options.send
    this.sleep = options.sleep
    this.random = options.random ?? Math.random
    this.baseDelayMs = options.baseDelayMs ?? 1_000
    this.maxDelayMs = options.maxDelayMs ?? 30_000
    this.onAcknowledged = options.onAcknowledged ?? (() => undefined)
  }

  changed(sessionId: number, status?: ObservedSessionStatus): void {
    const state = this.states.get(sessionId) ?? {
      revision: 0,
      acknowledgedRevision: 0,
      running: null,
      status: status ?? 'not_running',
    }
    state.revision += 1
    if (status !== undefined) state.status = status
    this.states.set(sessionId, state)
    if (!state.running) {
      const running = this.run(sessionId, state).finally(() => {
        if (state.running === running) state.running = null
      })
      state.running = running
    }
  }

  waitForIdle(sessionId: number): Promise<void> {
    return this.states.get(sessionId)?.running ?? Promise.resolve()
  }

  private async run(sessionId: number, state: NotificationState): Promise<void> {
    let failures = 0
    while (state.acknowledgedRevision < state.revision) {
      const sentRevision = state.revision
      try {
        const acknowledgement = await this.send(sessionId)
        if (acknowledgement.status !== 'acknowledged' || acknowledgement.sessionId !== sessionId)
          throw new Error('Malformed status acknowledgement')
        if (acknowledgement.observedStatus !== state.status || sentRevision !== state.revision)
          throw new Error('Stale status acknowledgement')
        await this.onAcknowledged(sessionId, acknowledgement.observedStatus)
        state.acknowledgedRevision = sentRevision
        failures = 0
      } catch {
        failures += 1
        const exponential = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (failures - 1))
        await this.sleep(exponential + Math.floor(exponential * this.random()))
      }
    }
  }
}

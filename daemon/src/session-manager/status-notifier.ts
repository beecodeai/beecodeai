export type ObservedSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'ended'
  | 'failed'

export interface StatusAcknowledgement {
  status: 'acknowledged'
  session_id: string
  observed_status: ObservedSessionStatus
}

interface NotificationState {
  revision: number
  acknowledgedRevision: number
  status: ObservedSessionStatus
  running: Promise<void> | null
}

export interface StatusNotifierOptions {
  send(sessionId: string): Promise<StatusAcknowledgement>
  sleep(ms: number): Promise<void>
  random?: () => number
  baseDelayMs?: number
  maxDelayMs?: number
  onAcknowledged?: (
    sessionId: string,
    observedStatus: ObservedSessionStatus,
  ) => boolean | Promise<boolean>
}

export class StatusNotifier {
  private readonly states = new Map<string, NotificationState>()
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
    this.onAcknowledged = options.onAcknowledged ?? (() => true)
  }

  changed(sessionId: string, status?: ObservedSessionStatus): void {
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

  waitForIdle(sessionId: string): Promise<void> {
    return this.states.get(sessionId)?.running ?? Promise.resolve()
  }

  private async run(sessionId: string, state: NotificationState): Promise<void> {
    let failures = 0
    while (state.acknowledgedRevision < state.revision) {
      const sentRevision = state.revision
      try {
        const acknowledgement = await this.send(sessionId)
        if (acknowledgement.status !== 'acknowledged' || acknowledgement.session_id !== sessionId)
          throw new Error('Malformed status acknowledgement')
        if (acknowledgement.observed_status !== state.status || sentRevision !== state.revision)
          throw new Error('Stale status acknowledgement')
        if (!(await this.onAcknowledged(sessionId, acknowledgement.observed_status)))
          throw new Error('Status acknowledgement was not accepted')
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

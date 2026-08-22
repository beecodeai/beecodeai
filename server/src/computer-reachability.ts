import { and, eq, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers } from './db/schema.js'

export type ComputerReachability = 'unknown' | 'online' | 'offline'

const DEFAULT_OFFLINE_AFTER_MS = 90_000

export function deriveComputerReachability(
  lastSeenAt: number | null,
  at = Date.now(),
  offlineAfterMs = DEFAULT_OFFLINE_AFTER_MS,
): ComputerReachability {
  if (lastSeenAt === null) return 'unknown'
  return at - lastSeenAt <= offlineAfterMs ? 'online' : 'offline'
}

interface Options {
  publish(event: { type: 'computer.updated'; computerId: number }): void
  now?: () => number
  intervalMs?: number
  offlineAfterMs?: number
}

export class ComputerReachabilityService {
  private readonly states = new Map<number, ComputerReachability>()
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly offlineAfterMs: number
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly db: ServerOrm,
    private readonly options: Options,
  ) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? 30_000
    this.offlineAfterMs = options.offlineAfterMs ?? DEFAULT_OFFLINE_AFTER_MS
  }

  async start(): Promise<void> {
    if (this.timer) return
    await this.load(false)
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async tick(): Promise<void> {
    await this.load(true)
  }

  notePersistedEvidence(computerId: number, lastSeenAt = this.now()): void {
    this.record(computerId, deriveComputerReachability(lastSeenAt, this.now(), this.offlineAfterMs))
  }

  async recordSuccessfulRpc(endpoint: string): Promise<void> {
    const at = this.now()
    const updated = await this.db
      .update(computers)
      .set({ lastSeenAt: at })
      .where(
        and(
          eq(computers.daemonEndpoint, endpoint.replace(/\/+$/, '')),
          isNull(computers.deletedAt),
        ),
      )
      .returning({ id: computers.id })
    for (const row of updated) this.notePersistedEvidence(row.id, at)
  }

  private async load(publish: boolean): Promise<void> {
    const rows = await this.db
      .select({ id: computers.id, lastSeenAt: computers.lastSeenAt })
      .from(computers)
      .where(isNull(computers.deletedAt))
    const found = new Set(rows.map((row) => row.id))
    for (const id of this.states.keys()) if (!found.has(id)) this.states.delete(id)
    const at = this.now()
    for (const row of rows) {
      const reachability = deriveComputerReachability(row.lastSeenAt, at, this.offlineAfterMs)
      if (publish) this.record(row.id, reachability)
      else this.states.set(row.id, reachability)
    }
  }

  private record(computerId: number, reachability: ComputerReachability): void {
    const previous = this.states.get(computerId) ?? 'unknown'
    this.states.set(computerId, reachability)
    if (previous !== reachability) this.options.publish({ type: 'computer.updated', computerId })
  }
}

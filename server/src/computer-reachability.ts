import { isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers } from './db/schema.js'

export type ComputerReachability = 'unknown' | 'online' | 'offline'

/**
 * 可达性以「执行隧道是否注册」为唯一权威：Server 能驱动这台电脑才算 online。
 * lastSeenAt 只用于区分 unknown（从未见过）与 offline（见过但现在隧道不在）；
 * 心跳新鲜度不再参与判定（心跳是 daemon→Server 方向，隧道断了它照样通）。
 */
export function deriveComputerReachability(
  lastSeenAt: number | null,
  tunnelReachable: boolean,
): ComputerReachability {
  if (lastSeenAt === null) return 'unknown'
  return tunnelReachable ? 'online' : 'offline'
}

interface Options {
  publish(event: { type: 'computer.updated'; computerId: number }): void
  /** 当前执行隧道是否已注册（Server 能反向调用该电脑）。 */
  isTunnelReachable(computerId: number): boolean
  now?: () => number
  intervalMs?: number
}

export class ComputerReachabilityService {
  private readonly states = new Map<number, ComputerReachability>()
  private readonly now: () => number
  private readonly intervalMs: number
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly db: ServerOrm,
    private readonly options: Options,
  ) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? 30_000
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

  /**
   * 有一条「Server 观测到该电脑」的证据（隧道注册/成功请求/心跳）。可达性仍由
   * isTunnelReachable 统一判定，所以心跳路径不会把隧道已断的电脑算成 online。
   */
  notePersistedEvidence(computerId: number, lastSeenAt = this.now()): void {
    this.record(
      computerId,
      deriveComputerReachability(lastSeenAt, this.options.isTunnelReachable(computerId)),
    )
  }

  private async load(publish: boolean): Promise<void> {
    const rows = await this.db
      .select({ id: computers.id, lastSeenAt: computers.lastSeenAt })
      .from(computers)
      .where(isNull(computers.deletedAt))
    const found = new Set(rows.map((row) => row.id))
    for (const id of this.states.keys()) if (!found.has(id)) this.states.delete(id)
    for (const row of rows) {
      const reachability = deriveComputerReachability(
        row.lastSeenAt,
        this.options.isTunnelReachable(row.id),
      )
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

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
}

export class ComputerReachabilityService {
  private readonly states = new Map<number, ComputerReachability>()
  private readonly now: () => number

  constructor(
    private readonly db: ServerOrm,
    private readonly options: Options,
  ) {
    this.now = options.now ?? Date.now
  }

  /**
   * 启动时把库里已有的电脑装进状态表，避免首个事件被当成 unknown→X 的假变更。
   *
   * 之后不轮询：所有变更都有事件推动（隧道注册/断开、成功请求、心跳落库、删除电脑），
   * 读可达性时也是按隧道状态实时推导，不依赖这张表，定时器没有正确性职责。
   * 定时器是「lastSeenAt 超过 90s 算 offline」时代留下的，判定改成隧道之后就该删。
   */
  async start(): Promise<void> {
    const rows = await this.db
      .select({ id: computers.id, lastSeenAt: computers.lastSeenAt })
      .from(computers)
      .where(isNull(computers.deletedAt))
    for (const row of rows) {
      this.states.set(
        row.id,
        deriveComputerReachability(row.lastSeenAt, this.options.isTunnelReachable(row.id)),
      )
    }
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

  private record(computerId: number, reachability: ComputerReachability): void {
    const previous = this.states.get(computerId) ?? 'unknown'
    this.states.set(computerId, reachability)
    if (previous !== reachability) this.options.publish({ type: 'computer.updated', computerId })
  }
}

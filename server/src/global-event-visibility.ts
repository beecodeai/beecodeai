import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers, repos, teams } from './db/schema.js'
import type { GlobalEvent } from './global-events.js'
import { visibleTeamIds } from './repo-visibility.js'

/** WS 连接身份：Human principal 的 userId + 认证时的超管标记（降级有 accessChanges 断连兜底）。 */
export interface WsIdentity {
  userId: number
  isSuperAdmin: boolean
}

/**
 * 事件作用域：每个事件解析一次，再对所有连接复用。
 * 解析阶段做完「先排除」的判断（库软删、电脑不存在），匹配阶段只做身份比对。
 */
export type EventScope =
  | { kind: 'task'; teamId: number }
  | { kind: 'session'; teamId: number; ownerUserId: number; teamLive: () => Promise<boolean> }
  | { kind: 'repo'; teamId: number }
  | { kind: 'computer'; ownerUserId: number }

const TTL_MS = 1000

type Cached<T> = { value: Promise<T>; expiresAt: number }

/**
 * 全局事件的可见性判定。
 *
 * 语义与 HTTP 读判定同义（server/src/resource-access.ts）：
 * - task   : 可见团队集合包含 teamId（集合已排除 system 与软删团队）
 * - session: 团队命中，或「设备 owner + 团队存活（存在、未软删、非 system）」
 * - repo   : 可见团队集合包含 teamId（不判库是否已删——删除通知必须到达）
 * - computer: 电脑 owner 或超管（不判电脑是否已删——删除通知必须到达）
 *
 * 两类小缓存都按 1 秒、值存 Promise（单飞），且只在需要时查询。
 */
export class GlobalEventVisibility {
  private readonly teamLiveCache = new Map<number, Cached<boolean>>()
  private readonly repoDeletedCache = new Map<number, Cached<boolean>>()

  constructor(
    private readonly db: ServerOrm,
    private readonly now: () => number = Date.now,
  ) {}

  async resolveScope(event: GlobalEvent): Promise<EventScope | null> {
    switch (event.type) {
      case 'task.created':
      case 'task.updated': {
        // 已删库的关联事件不投递：界面收敛由 repo.updated 负责。
        if (await this.isRepoDeleted(event.repoId)) return null
        return { kind: 'task', teamId: event.teamId }
      }
      case 'session.created':
      case 'session.updated': {
        if (await this.isRepoDeleted(event.repoId)) return null
        let live: Promise<boolean> | undefined
        return {
          kind: 'session',
          teamId: event.teamId,
          ownerUserId: event.ownerUserId,
          // 同一事件内多个连接共用一次查询。
          teamLive: () => (live ??= this.isTeamLive(event.teamId)),
        }
      }
      case 'repo.updated':
        return { kind: 'repo', teamId: event.teamId }
      case 'computer.updated': {
        const ownerUserId = await this.computerOwner(event.computerId)
        return ownerUserId === null ? null : { kind: 'computer', ownerUserId }
      }
    }
  }

  async matches(scope: EventScope, identity: WsIdentity): Promise<boolean> {
    if (scope.kind === 'task' || scope.kind === 'repo') {
      return (await this.teamIds(identity)).has(scope.teamId)
    }
    if (scope.kind === 'session') {
      if ((await this.teamIds(identity)).has(scope.teamId)) return true
      if (scope.ownerUserId !== identity.userId) return false
      // 设备 owner 例外：先确认团队存活（软删/system 团队的会话不投递）。
      return scope.teamLive()
    }
    return identity.isSuperAdmin || scope.ownerUserId === identity.userId
  }

  private teamIds(identity: WsIdentity): Promise<Set<number>> {
    return visibleTeamIds(this.db, identity)
  }

  /** 团队存活：存在、未软删、非 system。 */
  private isTeamLive(teamId: number): Promise<boolean> {
    return this.memo(this.teamLiveCache, teamId, async () => {
      const [row] = await this.db
        .select({ isSystem: teams.isSystem, deletedAt: teams.deletedAt })
        .from(teams)
        .where(eq(teams.id, teamId))
        .limit(1)
      return row !== undefined && row.deletedAt === null && row.isSystem === false
    })
  }

  /** 库是否已软删；库行缺失按未删除处理（与 taskRepoNotDeleted 一致）。 */
  private isRepoDeleted(repoId: number): Promise<boolean> {
    return this.memo(this.repoDeletedCache, repoId, async () => {
      const [row] = await this.db
        .select({ deletedAt: repos.deletedAt })
        .from(repos)
        .where(eq(repos.id, repoId))
        .limit(1)
      return row !== undefined && row.deletedAt !== null
    })
  }

  /** 电脑 owner；电脑行缺失返回 null。不判 deletedAt：删除通知也要发给 owner / 超管。 */
  private async computerOwner(computerId: number): Promise<number | null> {
    const [row] = await this.db
      .select({ ownerUserId: computers.ownerUserId })
      .from(computers)
      .where(eq(computers.id, computerId))
      .limit(1)
    return row === undefined ? null : Number(row.ownerUserId)
  }

  private memo<T>(cache: Map<number, Cached<T>>, key: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key)
    if (hit && hit.expiresAt > this.now()) return hit.value
    const value = load()
    cache.set(key, { value, expiresAt: this.now() + TTL_MS })
    value.catch(() => cache.delete(key))
    return value
  }
}

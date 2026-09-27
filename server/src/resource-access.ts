import { and, eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { agents, computers } from './db/schema.js'
import { type RepoReadActor, resolveRepoReadActor } from './repo-visibility.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * Computer / Agent 控制类的归属判定（owner + 超管），与代码库读判定共用同一个 actor。
 *
 * actor 语义复用 repo-visibility 的 resolveRepoReadActor：Human 取本人，
 * Agent principal 取其 Computer owner（含超管）。
 *
 * 语义（Boss 2026-09-28 定：软删=删除）：
 * - Computer/Agent 不存在或软删 -> 404（不泄漏软删对象的存在性）
 * - 存在但非 owner 且非超管 -> 403 PermissionDenied
 */
export type ResourceActor = RepoReadActor

type TransactionOrm = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
/** 允许在事务内做判定：ServerOrm 或事务句柄。 */
export type ResourceDb = ServerOrm | TransactionOrm

export async function resolveResourceActor(ctx: HandlerCtx): Promise<ResourceActor | null> {
  return resolveRepoReadActor(ctx)
}

export async function requireResourceActor(ctx: HandlerCtx): Promise<ResourceActor> {
  const actor = await resolveResourceActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', 'Authentication is required')
  return actor
}

/** 不存在或软删 -> 404；非 owner/超管 -> 403；返回 Computer 行。 */
export async function assertComputerControl(
  db: ResourceDb,
  actor: ResourceActor,
  computerId: number,
  message = '你没有权限操作该电脑',
): Promise<typeof computers.$inferSelect> {
  const [row] = await db.select().from(computers).where(eq(computers.id, computerId)).limit(1)
  if (!row || row.deletedAt !== null)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId })
  if (!actor.isSuperAdmin && Number(row.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', message)
  return row
}

/** Agent 或其 Computer 不存在/软删 -> 404；非 owner/超管 -> 403；返回 Agent 行。 */
export async function assertAgentControl(
  db: ResourceDb,
  actor: ResourceActor,
  agentId: number,
  message = '你没有权限操作该智能体',
): Promise<typeof agents.$inferSelect> {
  const [row] = await db
    .select({
      agent: agents,
      ownerUserId: computers.ownerUserId,
      computerDeletedAt: computers.deletedAt,
    })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(eq(agents.id, agentId))
    .limit(1)
  if (!row || row.agent.deletedAt !== null || row.computerDeletedAt !== null)
    throw new RpcError('ObjectNotFound', 'agent not found', {
      objectType: 'agent',
      objectId: String(agentId),
    })
  if (!actor.isSuperAdmin && Number(row.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', message)
  return row.agent
}

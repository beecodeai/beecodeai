import { and, eq, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { agents, computers, memoryPools, repos } from './db/schema.js'
import {
  canManageRepo,
  canReadRepo,
  type RepoReadActor,
  resolveRepoReadActor,
} from './repo-visibility.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * Memory / MemoryPool 的归属判定（个人资源）。
 *
 * actor 语义复用 repo-visibility 的 resolveRepoReadActor：Human 取本人，
 * Agent principal 取其 Computer owner（含超管）。判定与 daemon 运行时注入无关
 * （daemon 走 listAgentMemoryStateForSession，是受信内部路径）。
 */
export type MemoryActor = RepoReadActor

type TransactionOrm = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
/** 允许在事务内做判定：ServerOrm 或事务句柄。 */
export type MemoryDb = ServerOrm | TransactionOrm

export async function resolveMemoryActor(ctx: HandlerCtx): Promise<MemoryActor> {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', 'Authentication is required')
  return actor
}

function permissionDenied(message: string): never {
  throw new RpcError('PermissionDenied', message)
}

function memoryPoolNotFound(poolId: number): never {
  throw new RpcError('ObjectNotFound', '记忆池不存在', {
    objectType: 'memoryPool',
    objectId: poolId,
  })
}

function agentNotFound(agentId: number): never {
  throw new RpcError('ObjectNotFound', 'Agent 不存在', { objectType: 'agent', objectId: agentId })
}

function repoNotFound(repoId: number): never {
  throw new RpcError('ObjectNotFound', 'Repo 不存在', { objectType: 'repo', objectId: repoId })
}

/** 池缺失/软删 -> 404；非 owner 且非超管 -> 403；返回池行。 */
export async function assertMemoryPoolOwner(
  db: MemoryDb,
  actor: MemoryActor,
  poolId: number,
): Promise<typeof memoryPools.$inferSelect> {
  const [pool] = await db.select().from(memoryPools).where(eq(memoryPools.id, poolId)).limit(1)
  if (!pool || pool.deletedAt !== null) memoryPoolNotFound(poolId)
  if (!actor.isSuperAdmin && Number(pool.ownerUserId) !== actor.userId)
    permissionDenied('你没有权限操作该记忆池')
  return pool
}

/**
 * 同 assertMemoryPoolOwner，但不要求池处于未删状态。
 * 用于「已归属 Memory 的逐条判定」：池被软删后，其 Memory 仍可被 owner forget/restore/purge。
 */
export async function assertMemoryPoolOwnerAnyState(
  db: MemoryDb,
  actor: MemoryActor,
  poolId: number,
): Promise<typeof memoryPools.$inferSelect> {
  const [pool] = await db.select().from(memoryPools).where(eq(memoryPools.id, poolId)).limit(1)
  if (!pool) memoryPoolNotFound(poolId)
  if (!actor.isSuperAdmin && Number(pool.ownerUserId) !== actor.userId)
    permissionDenied('你没有权限操作该记忆池')
  return pool
}

/** Agent 缺失/软删 -> 404；其 Computer owner 非 actor 且非超管 -> 403。 */
export async function assertAgentOwner(
  db: MemoryDb,
  actor: MemoryActor,
  agentId: number,
): Promise<void> {
  const [row] = await db
    .select({ id: agents.id, ownerUserId: computers.ownerUserId })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(and(eq(agents.id, agentId), isNull(agents.deletedAt), isNull(computers.deletedAt)))
    .limit(1)
  if (!row) agentNotFound(agentId)
  if (!actor.isSuperAdmin && Number(row.ownerUserId) !== actor.userId)
    permissionDenied('你没有权限操作该 Agent 的记忆池绑定')
}

/** repo 缺失/软删 -> 404；不可读 -> 403。 */
export async function assertRepoMemoryRead(
  db: MemoryDb,
  actor: MemoryActor,
  repoId: number,
): Promise<void> {
  const [row] = await db
    .select({ id: repos.id, deletedAt: repos.deletedAt })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  if (!row || row.deletedAt !== null) repoNotFound(repoId)
  if (!(await canReadRepo(db, actor, repoId))) permissionDenied('你没有权限查看该代码库的记忆')
}

/**
 * 同 assertRepoMemoryWrite，但不因 repo 软删而 404。
 * 用于「已归属 Memory 的逐条判定」。
 */
export async function assertRepoMemoryWriteAnyState(
  db: MemoryDb,
  actor: MemoryActor,
  repoId: number,
): Promise<void> {
  const [row] = await db.select({ id: repos.id }).from(repos).where(eq(repos.id, repoId)).limit(1)
  if (!row) repoNotFound(repoId)
  if (!(await canManageRepo(db, actor, repoId))) permissionDenied('你没有权限修改该代码库的记忆')
}

/** repo 缺失/软删 -> 404；不可写 -> 403。 */
export async function assertRepoMemoryWrite(
  db: MemoryDb,
  actor: MemoryActor,
  repoId: number,
): Promise<void> {
  const [row] = await db
    .select({ id: repos.id, deletedAt: repos.deletedAt })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  if (!row || row.deletedAt !== null) repoNotFound(repoId)
  if (!(await canManageRepo(db, actor, repoId))) permissionDenied('你没有权限修改该代码库的记忆')
}

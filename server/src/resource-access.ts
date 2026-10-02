import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { agents, computers, repos, sessions, tasks } from './db/schema.js'
import { canUseRepo, type RepoReadActor, resolveRepoReadActor } from './repo-visibility.js'
import { isPrivilegedExecutor, resolveRequestAuthor } from './request-author-context.js'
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

/**
 * 任务访问判定（写操作 / 评论）：任务存在 -> canUseRepo(task.repoId) ∪ 超管。
 * 不存在 -> 404；存在但非成员 -> 403。父委派不在此判定内，调用点按「或」并上。
 */
export async function assertTaskAccess(
  db: ResourceDb,
  actor: ResourceActor,
  taskId: number,
): Promise<typeof tasks.$inferSelect> {
  const [row] = await db
    .select({ task: tasks, repoDeletedAt: repos.deletedAt })
    .from(tasks)
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!row || row.repoDeletedAt !== null)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(taskId),
    })
  if (!(await canUseRepo(db, actor, Number(row.task.repoId))))
    throw new RpcError('PermissionDenied', '你没有权限操作该任务')
  return row.task
}

/**
 * 会话读+控制判定：Session 存在 -> canUseRepo(其任务库) ∪ (Human 且 actor == 设备 owner) ∪ 超管。
 * 不存在 -> 404；无权 -> 403。设备 owner 豁免仅 Human（Agent 走任务库成员）。
 */
export async function assertSessionAccess(
  db: ResourceDb,
  actor: ResourceActor,
  sessionId: number,
  opts: { human: boolean; allowSystemTest?: boolean },
): Promise<typeof sessions.$inferSelect> {
  const [row] = await db
    .select({ session: sessions, ownerUserId: computers.ownerUserId })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!row) throw new RpcError('SessionNotFound', 'Session not found', { sessionId })
  const [task] = await db
    .select({ repoId: tasks.repoId, repoType: repos.repoType, repoDeletedAt: repos.deletedAt })
    .from(tasks)
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, row.session.taskId))
    .limit(1)
  // 软删库的会话按不存在处理（先于超管/设备 owner/allowSystemTest）
  if (task?.repoDeletedAt != null)
    throw new RpcError('SessionNotFound', 'Session not found', { sessionId })
  // 系统自检库无 owner/成员（system-test-repo.ts）；daemon 数据 RPC 对它豁免库成员判定，
  // 仅保留 owner-active（actor 解析已判）+ handler 的 assertSessionComputer 同机约束。
  if (opts.allowSystemTest && task?.repoType === 'systemTest') return row.session
  if (actor.isSuperAdmin) return row.session
  if (task && (await canUseRepo(db, actor, Number(task.repoId)))) return row.session
  if (opts.human && Number(row.ownerUserId) === actor.userId) return row.session
  throw new RpcError('PermissionDenied', '你没有权限访问该会话')
}

/**
 * 受限操作的 Agent 门：Human 放行；Agent principal 仅「特权 executor」或超管放行，其余 403。
 * 用于凭证管理/共享、credential/get（明文 reveal）、库治理。
 */
export async function assertHumanOrPrivileged(ctx: HandlerCtx): Promise<void> {
  if (!ctx.agentPrincipal) return
  const actor = await resolveResourceActor(ctx)
  if (actor?.isSuperAdmin) return
  const author = await resolveRequestAuthor(ctx)
  if (!(await isPrivilegedExecutor(ctx.deps.db.orm, author)))
    throw new RpcError('PermissionDenied', '该操作需要人类成员或特权执行者')
}

import { eq } from 'drizzle-orm'
import { computerSafeColumns } from './computer-columns.js'
import { CREDENTIAL_NOT_DECLARED_MESSAGE } from './credential-access.js'
import type { ServerOrm } from './db/database.js'
import { agents, computers, repos, sessions, tasks, teams } from './db/schema.js'
import { isPrivilegedExecutorByTask } from './privileged-executor.js'
import { canReadTeam, type RepoReadActor, resolveRepoReadActor } from './repo-visibility.js'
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
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  return actor
}

/** 不存在或软删 -> 404；非 owner/超管 -> 403；返回 Computer 行。 */
export async function assertComputerControl(
  db: ResourceDb,
  actor: ResourceActor,
  computerId: number,
  message = '你没有权限操作该电脑',
): Promise<Omit<typeof computers.$inferSelect, 'computerToken'>> {
  const [row] = await db
    .select(computerSafeColumns)
    .from(computers)
    .where(eq(computers.id, computerId))
    .limit(1)
  if (!row || row.deletedAt !== null)
    throw new RpcError('ComputerNotFound', '电脑不存在', { computerId })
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
    throw new RpcError('ObjectNotFound', '对象不存在', {
      objectType: 'agent',
      objectId: String(agentId),
    })
  if (!actor.isSuperAdmin && Number(row.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', message)
  return row.agent
}

/**
 * 任务访问判定（写操作 / 评论）：任务存在 -> 团队成员 ∪ 超管。
 * 不存在/库软删 -> 404；存在但非成员 -> 403。父委派不在此判定内，调用点按「或」并上。
 */
export async function assertTaskAccess(
  db: ResourceDb,
  actor: ResourceActor,
  taskId: number,
): Promise<typeof tasks.$inferSelect> {
  const [row] = await db
    .select({
      task: tasks,
      teamIsSystem: teams.isSystem,
      teamDeletedAt: teams.deletedAt,
      repoDeletedAt: repos.deletedAt,
    })
    .from(tasks)
    .leftJoin(teams, eq(teams.id, tasks.teamId))
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!row || row.repoDeletedAt !== null || row.teamDeletedAt !== null)
    throw new RpcError('ObjectNotFound', '对象不存在', {
      objectType: 'task',
      objectId: String(taskId),
    })
  // system 团队是隐藏自检域：与会话 RPC 的 allowSystemTest 同一豁免（按团队而不是 repoType）。
  if (row.teamIsSystem === true) return row.task
  if (!(await canReadTeam(db, actor, Number(row.task.teamId))))
    throw new RpcError('PermissionDenied', '你没有权限操作该任务')
  return row.task
}

/**
 * 会话读+控制判定：Session 存在 -> 团队成员 ∪ (Human 且 actor == 设备 owner) ∪ 超管。
 * 不存在 -> 404；无权 -> 403。设备 owner 豁免仅 Human（Agent 走团队成员）。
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
  if (!row) throw new RpcError('SessionNotFound', '对话不存在', { sessionId })
  const [task] = await db
    .select({
      teamId: tasks.teamId,
      teamIsSystem: teams.isSystem,
      teamDeletedAt: teams.deletedAt,
      repoDeletedAt: repos.deletedAt,
    })
    .from(tasks)
    .leftJoin(teams, eq(teams.id, tasks.teamId))
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, row.session.taskId))
    .limit(1)
  // 软删库/软删团队的会话按不存在处理（先于超管/设备 owner/allowSystemTest）
  if (task?.repoDeletedAt != null || task?.teamDeletedAt != null)
    throw new RpcError('SessionNotFound', '对话不存在', { sessionId })
  // system 团队是隐藏自检域；daemon 数据 RPC 对它豁免成员判定，仅保留 owner-active
  //（actor 解析已判）+ handler 的 assertSessionComputer 同机约束。
  if (opts.allowSystemTest && task?.teamIsSystem === true) return row.session
  if (actor.isSuperAdmin) return row.session
  if (task && (await canReadTeam(db, actor, Number(task.teamId)))) return row.session
  if (opts.human && Number(row.ownerUserId) === actor.userId) return row.session
  throw new RpcError('PermissionDenied', '你没有权限访问该对话')
}

/**
 * personal / team 凭证：这个 actor 能不能读（与 credential-routes.assertCanReadCredential 同一规则）。
 * task 凭证创建即并入任务声明，由 judgeCredentialAccess 的 declared 判定，不走这里。
 */
export async function canActorReadCredential(
  db: ResourceDb,
  actor: ResourceActor,
  row: Record<string, unknown>,
): Promise<boolean> {
  if (row.taskId !== null && row.taskId !== undefined) return false
  if (actor.isSuperAdmin) return true
  const teamId = row.teamId === null || row.teamId === undefined ? null : Number(row.teamId)
  if (teamId !== null) return canReadTeam(db, actor, teamId)
  const ownerUserId =
    row.ownerUserId === null || row.ownerUserId === undefined ? null : Number(row.ownerUserId)
  return ownerUserId !== null && ownerUserId === actor.userId
}

/**
 * credential/get、credential/reveal 的 Agent 门：特权执行者放行；此外，凭证已在
 * 当前任务声明集（tasks.credentialIds）内时也放行——补齐「能创建 = 能查看」。
 * 之后的业务判权（assertCanReadCredential）仍然生效。Human 直接放行。
 */
export async function assertHumanOrPrivilegedOrDeclared(
  ctx: HandlerCtx,
  credentialId: number,
): Promise<void> {
  if (!ctx.agentPrincipal) return
  if (
    await isPrivilegedExecutorByTask(
      ctx.deps.db.orm,
      ctx.agentPrincipal.agentId,
      ctx.agentPrincipal.taskId,
    )
  )
    return
  const [task] = await ctx.deps.db.orm
    .select({ credentialIds: tasks.credentialIds })
    .from(tasks)
    .where(eq(tasks.id, ctx.agentPrincipal.taskId))
    .limit(1)
  if (task?.credentialIds.includes(credentialId)) return
  throw new RpcError('PermissionDenied', CREDENTIAL_NOT_DECLARED_MESSAGE)
}

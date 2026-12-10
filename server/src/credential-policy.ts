import { eq } from 'drizzle-orm'
import { getRow, objectNotFound } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { teams, users } from './db/schema.js'
import { canReadTeam, type RepoReadActor, resolveRepoReadActor } from './repo-visibility.js'
import { assertTaskAccess, canActorReadCredential } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'

export type CredentialRow = Record<string, unknown>
export type HandlerCtx = Parameters<RpcHandler>[0]

export async function requireActor(ctx: HandlerCtx): Promise<RepoReadActor> {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  return actor
}

export function scopeOf(credential: CredentialRow): 'personal' | 'team' | 'task' {
  if (credential.taskId !== null && credential.taskId !== undefined) return 'task'
  return credential.teamId === null || credential.teamId === undefined ? 'personal' : 'team'
}

/**
 * 已删判据（含父对象）：凭证自身已删，或团队凭证的团队已删/不存在。
 * 团队删除后凭证即视为已删，读/写入口统一 404，超管也没有旁路。
 */
async function effectiveDeleted(orm: ServerOrm, credential: CredentialRow): Promise<boolean> {
  if (credential.deletedAt !== null && credential.deletedAt !== undefined) return true
  if (scopeOf(credential) !== 'team') return false
  const [team] = await orm
    .select({ deletedAt: teams.deletedAt })
    .from(teams)
    .where(eq(teams.id, Number(credential.teamId)))
    .limit(1)
  return team === undefined || team.deletedAt !== null
}

export async function activeCredential(orm: ServerOrm, id: number): Promise<CredentialRow> {
  const credential = await getRow(orm, 'credentials', id)
  if (!credential || (await effectiveDeleted(orm, credential))) objectNotFound('credential', id)
  return credential
}

/** task 凭证只读：save/update 在任何权限/超管判定之前显式拒绝（含超管）。 */
export function assertNotTaskScoped(credential: CredentialRow): void {
  if (scopeOf(credential) === 'task')
    throw new RpcError('InvalidParams', '任务凭证只读，不支持修改')
}

async function canManageCredential(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<boolean> {
  if (scopeOf(credential) === 'task') return false
  if (actor.isSuperAdmin) return true
  if (scopeOf(credential) === 'personal') return Number(credential.ownerUserId) === actor.userId
  // 团队凭证是团队资源：团队成员即可管理（与旧版库成员 canUseRepo 一致）。
  return canReadTeam(orm, actor, Number(credential.teamId))
}

export async function assertCanManage(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!(await canManageCredential(orm, actor, credential)))
    throw new RpcError('PermissionDenied', '你没有管理该凭证的权限')
}

/** owner 失效（个人被禁用/删除，或团队被删）→ 冻结：非超管不可管理、不可用。 */
export async function assertNotFrozen(
  orm: ServerOrm,
  actor: RepoReadActor,
  credential: CredentialRow,
): Promise<void> {
  if (!actor.isSuperAdmin && (await frozenState(orm, credential)))
    throw new RpcError('PermissionDenied', '该凭证已冻结，只有超级管理员可以处理')
}

async function frozenState(orm: ServerOrm, credential: CredentialRow): Promise<boolean> {
  if (scopeOf(credential) === 'task') return false
  if (scopeOf(credential) === 'personal') {
    if (credential.ownerUserId === null) return true
    const [owner] = await orm
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, Number(credential.ownerUserId)))
      .limit(1)
    return owner === undefined || owner.status !== 'active'
  }
  const [team] = await orm
    .select({ deletedAt: teams.deletedAt })
    .from(teams)
    .where(eq(teams.id, Number(credential.teamId)))
    .limit(1)
  return team === undefined || team.deletedAt !== null
}

/** credential/get / credential/reveal 共用的读取权限判定。 */
async function assertCanReadCredential(orm: ServerOrm, actor: RepoReadActor, row: CredentialRow) {
  const id = Number(row.id)
  // 软删=删除：已删凭证/已删团队的凭证对所有人（含超管）都按不存在处理。
  if (await effectiveDeleted(orm, row)) objectNotFound('credential', id)
  if (actor.isSuperAdmin) return
  const scope = scopeOf(row)
  if (scope === 'task') {
    await assertTaskAccess(orm, actor, Number(row.taskId))
    return
  }
  if (!(await canActorReadCredential(orm, actor, row)))
    throw new RpcError('PermissionDenied', '你没有访问该凭证的权限')
}

// 具名导出：直接加 export 前缀会让签名超过 100 列的 formatter 行宽而被折行，这里保持函数声明原样。
export { assertCanReadCredential }

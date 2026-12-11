import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { assertUsableAgent } from './active-agents.js'
import { type AuditFields, recordAudit, requireAuditActor } from './audit.js'
import {
  sql as db,
  IdSchema,
  stamp as now,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  resolveTeamOwner,
  teamAgentsByIds,
  teamMembersByTeam,
} from './business-shared.js'
import type { ServerDbHandle } from './db/database.js'
import {
  agents,
  computers,
  credentials,
  repos,
  tasks,
  teamMembers,
  teams,
  users,
} from './db/schema.js'
import { GITEA_PUSH_MIRROR_BUDGET_MS, pushMirrorRpcError } from './gitea-push-mirror-contract.js'
import { stopPushMirrorsForTeam } from './gitea-push-mirror-stop.js'
import { enqueueGiteaSync, enqueueTeamRepoRows, settleGiteaSync } from './gitea-sync-outbox.js'
import {
  enqueueTeamSync,
  GITEA_TEAM_ACCESS_BUDGET_MS,
  GITEA_TEAM_SYNC_BUDGET_MS,
  logTeamSyncError,
  readTeamGiteaAccess,
  scheduleTeamSync,
  syncTeam,
  syncTeamAccessNow,
} from './gitea-team-sync.js'
import { mapPostgresError } from './postgres-errors.js'
import {
  canGovernTeam,
  canReadTeam,
  clearRepoVisibilityCache,
  requireRepoReadActor,
  teamPermissionDenied,
  visibleTeamIds,
} from './repo-visibility.js'
import { requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { teamMemoryCount } from './services/memory-entry-store.js'
import { softDeleteCredentials } from './task-credentials.js'
import { taskRepoNotDeleted } from './task-visibility.js'
import { revokeUserFromOpenTasks } from './user-revocation.js'

const TeamNameSchema = z
  .string()
  .trim()
  .min(1, '团队名称不能为空')
  .max(80, '团队名称不能超过 80 个字符')
const TeamDescriptionSchema = z.string().nullable().optional()

function teamRow(row: typeof teams.$inferSelect) {
  return {
    id: Number(row.id),
    name: String(row.name),
    description: row.description === null ? null : String(row.description),
    ownerUserId: Number(row.ownerUserId),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

async function teamCounts(
  orm: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  teamIds: number[],
): Promise<{
  repoCounts: Map<number, number>
  openTaskCounts: Map<number, number>
}> {
  const repoCounts = new Map<number, number>()
  const openTaskCounts = new Map<number, number>()
  if (teamIds.length === 0) return { repoCounts, openTaskCounts }
  const [repoRows, taskRows] = await Promise.all([
    orm
      .select({ teamId: repos.teamId, count: sql<number>`count(*)::int` })
      .from(repos)
      .where(and(inArray(repos.teamId, teamIds), isNull(repos.deletedAt)))
      .groupBy(repos.teamId),
    orm
      .select({ teamId: tasks.teamId, count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(and(inArray(tasks.teamId, teamIds), eq(tasks.status, 'open'), taskRepoNotDeleted(orm)))
      .groupBy(tasks.teamId),
  ])
  for (const row of repoRows) repoCounts.set(Number(row.teamId), Number(row.count))
  for (const row of taskRows) openTaskCounts.set(Number(row.teamId), Number(row.count))
  return { repoCounts, openTaskCounts }
}

async function teamDetail(orm: Parameters<RpcHandler>[0]['deps']['db']['orm'], teamId: number) {
  const row = await orm.select().from(teams).where(eq(teams.id, teamId)).limit(1)
  const team = row[0]
  if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', teamId)
  const [owner, membersMap, repoRows, openTaskRows, taskRows, memberRows, memoryCount] =
    await Promise.all([
      resolveTeamOwner(orm, team.ownerUserId),
      teamMembersByTeam(orm, [teamId]),
      orm
        .select({ count: sql<number>`count(*)::int` })
        .from(repos)
        .where(and(eq(repos.teamId, teamId), isNull(repos.deletedAt))),
      orm
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.teamId, teamId), eq(tasks.status, 'open'), taskRepoNotDeleted(orm))),
      orm
        .select({ count: sql<number>`count(*)::int` })
        .from(tasks)
        .where(and(eq(tasks.teamId, teamId), taskRepoNotDeleted(orm))),
      orm
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(eq(teamMembers.teamId, teamId)),
      teamMemoryCount(orm, teamId),
    ])
  const memberUserIds = new Set<number>([Number(team.ownerUserId)])
  for (const member of memberRows) memberUserIds.add(Number(member.userId))
  const agents = await teamAgentsByIds(orm, teamId, numberArray(team.agentIds))
  return {
    ...teamRow(team),
    repoCount: Number(repoRows[0]?.count ?? 0),
    openTaskCount: Number(openTaskRows[0]?.count ?? 0),
    taskCount: Number(taskRows[0]?.count ?? 0),
    memberCount: memberUserIds.size,
    memoryCount,
    owner,
    members: membersMap.get(teamId) ?? [],
    agents,
  }
}

function teamNameConflict(error: unknown, name: string): never {
  const mapped = mapPostgresError(error)
  if (mapped instanceof RpcError && mapped.code === 'ObjectAlreadyExists')
    throw new RpcError('TeamNameExists', '团队名称已存在', { name }, 409)
  throw mapped
}

const teamCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ name: TeamNameSchema, description: TeamDescriptionSchema }), raw)
  const orm = db(ctx)
  const actor = await requireResourceActor(ctx)
  // 特权执行者的 actor 已镜像任务负责人；普通 Agent 的 actor 就是 computer owner。
  const ownerUserId = actor.userId
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  try {
    const created = await orm.transaction(async (tx) => {
      const [row] = await tx
        .insert(teams)
        .values({
          ownerUserId,
          name: p.name,
          description: p.description ?? null,
          createdAt: at,
          updatedAt: at,
        })
        .returning()
      if (!row) throw new Error('Team insert returned no row')
      await recordAudit(tx, {
        action: 'team/create',
        targetType: 'team',
        targetId: row.id,
        targetName: row.name,
        actor: auditActor,
        after: { name: row.name, ownerUserId: row.ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    clearRepoVisibilityCache()
    return await teamDetail(orm, Number(created.id))
  } catch (error) {
    teamNameConflict(error, p.name)
  }
}

const teamList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleTeamIds(orm, actor))]
  if (visible.length === 0) return { items: [] }
  const rows = await orm
    .select()
    .from(teams)
    .where(and(inArray(teams.id, visible), isNull(teams.deletedAt), eq(teams.isSystem, false)))
    .orderBy(asc(teams.id))
  const { repoCounts, openTaskCounts } = await teamCounts(orm, visible)
  return {
    items: rows.map((row) => ({
      ...teamRow(row),
      repoCount: repoCounts.get(Number(row.id)) ?? 0,
      openTaskCount: openTaskCounts.get(Number(row.id)) ?? 0,
    })),
  }
}

const teamGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const [team] = await orm.select().from(teams).where(eq(teams.id, p.id)).limit(1)
  if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.id)
  if (!(await canReadTeam(orm, actor, p.id))) teamPermissionDenied()
  return teamDetail(orm, p.id)
}

const teamUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: TeamNameSchema.optional(),
      description: z.string().nullable().optional(),
      ownerUserId: IdSchema.optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canGovernTeam(orm, actor, p.id))) teamPermissionDenied()
  const [current] = await orm.select().from(teams).where(eq(teams.id, p.id)).limit(1)
  if (!current || current.deletedAt !== null || current.isSystem) objectNotFound('team', p.id)
  const changesOwner = p.ownerUserId !== undefined && p.ownerUserId !== Number(current.ownerUserId)
  if (changesOwner && p.ownerUserId !== undefined) {
    const [user] = await orm
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, p.ownerUserId))
      .limit(1)
    if (!user) objectNotFound('user', p.ownerUserId)
  }
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  const nameChanged = p.name !== undefined && p.name !== current.name
  let outboxRevision: number | null = null
  try {
    const { row: updated, outboxRevision: revision } = await orm.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(teams)
        .where(eq(teams.id, p.id))
        .for('update')
        .limit(1)
      if (!locked || locked.deletedAt !== null || locked.isSystem) objectNotFound('team', p.id)
      const [row] = await tx
        .update(teams)
        .set({
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.ownerUserId !== undefined ? { ownerUserId: p.ownerUserId } : {}),
          updatedAt: at,
        })
        .where(and(eq(teams.id, p.id), isNull(teams.deletedAt)))
        .returning()
      if (!row) objectNotFound('team', p.id)
      if (changesOwner && p.ownerUserId !== undefined) {
        // owner 不进成员表：转移时删掉新 owner 的历史成员行。
        await tx
          .delete(teamMembers)
          .where(and(eq(teamMembers.teamId, p.id), eq(teamMembers.userId, p.ownerUserId)))
      }
      const before: AuditFields = {}
      const after: AuditFields = {}
      if (p.name !== undefined && row.name !== current.name) {
        before.name = current.name
        after.name = row.name
      }
      if (p.description !== undefined && row.description !== current.description) {
        before.description = current.description
        after.description = row.description
      }
      if (changesOwner) {
        before.ownerUserId = current.ownerUserId
        after.ownerUserId = row.ownerUserId
      }
      if (Object.keys(after).length > 0)
        await recordAudit(tx, {
          action: 'team/update',
          targetType: 'team',
          targetId: row.id,
          targetName: row.name,
          actor: auditActor,
          before,
          after,
          sourceIp: ctx.sourceIp ?? null,
          requestId: ctx.requestId,
        })
      let revision: number | null = null
      if (changesOwner || nameChanged) revision = await enqueueGiteaSync(tx, 'team', p.id)
      if (changesOwner) await enqueueTeamRepoRows(tx, p.id)
      return { row, outboxRevision: revision }
    })
    outboxRevision = revision
    clearRepoVisibilityCache()
    if (changesOwner) ctx.deps.accessChanges.publish([Number(current.ownerUserId)])
    // 改名只改投影，负责人变化会改成员集合；描述变化不触发 Gitea 同步。
    // createTeam:false：不能因为改名给从未开通过的团队凭空建 Gitea 团队。
    if (outboxRevision !== null) {
      const revision = outboxRevision
      void scheduleTeamSync(orm, ctx.deps.secretBox, p.id)
        .then(async (result) => {
          if (!result.error) await settleGiteaSync(orm, 'team', p.id, revision)
        })
        .catch(logTeamSyncError)
    }
    return await teamDetail(orm, Number(updated.id))
  } catch (error) {
    teamNameConflict(error, p.name ?? String(current.name))
  }
}

const teamDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canGovernTeam(orm, actor, p.id))) teamPermissionDenied()
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  let outboxRevision: number | null = null
  // 停代码同步是 Gitea 网络动作，必须放在事务外：主机版只有 1 个数据库连接，事务跨越网络
  // 会把它占住，期间其它请求都会等到连接超时才失败。
  // fail-closed 顺序不变：先挡「团队下还有活库」，再停镜像，任一条停失败就抛出，删除事务不会开始。
  const liveRepoCount = async (handle: ServerDbHandle) => {
    const [row] = await handle
      .select({ count: sql<number>`count(*)::int` })
      .from(repos)
      .where(and(eq(repos.teamId, p.id), isNull(repos.deletedAt)))
    return Number(row?.count ?? 0)
  }
  const [teamBefore] = await orm.select().from(teams).where(eq(teams.id, p.id)).limit(1)
  if (!teamBefore || teamBefore.deletedAt !== null || teamBefore.isSystem)
    objectNotFound('team', p.id)
  const reposBefore = await liveRepoCount(orm)
  if (reposBefore > 0)
    throw new RpcError('TeamHasRepos', '团队下仍有代码库，不能删除', { repoCount: reposBefore })
  try {
    await stopPushMirrorsForTeam({
      orm,
      box: ctx.deps.secretBox,
      teamId: p.id,
      deadline: Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
    })
  } catch (error) {
    throw pushMirrorRpcError(error)
  }
  await orm.transaction(async (tx) => {
    const [team] = await tx.select().from(teams).where(eq(teams.id, p.id)).for('update')
    if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.id)
    // 停镜像期间可能有新库挂进来：进事务后再挡一次，避免把有活库的团队删掉。
    const repoCount = await liveRepoCount(tx)
    if (repoCount > 0)
      throw new RpcError('TeamHasRepos', '团队下仍有代码库，不能删除', { repoCount })
    // 团队软删 = 删除：团队凭证一并软删并清空秘密；任务读侧过滤，不回写 tasks.credentialIds。
    const teamCredentialRows = await tx
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.teamId, p.id), isNull(credentials.deletedAt)))
    if (teamCredentialRows.length > 0)
      await softDeleteCredentials(
        tx,
        teamCredentialRows.map((row) => Number(row.id)),
        at,
      )
    await tx.update(teams).set({ deletedAt: at, updatedAt: at }).where(eq(teams.id, p.id))
    await recordAudit(tx, {
      action: 'team/delete',
      targetType: 'team',
      targetId: p.id,
      targetName: team.name,
      actor: auditActor,
      before: { name: team.name, ownerUserId: team.ownerUserId },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    outboxRevision = await enqueueGiteaSync(tx, 'team', p.id)
  })
  clearRepoVisibilityCache()
  // 删除已完成 DB 软删；Gitea 收敛失败不阻断删除，失败项保留映射与 error，
  // 由 Git 配置的「同步失败」重试。预算从进队列前开始算，排队计入。
  let giteaSyncError: string | null = null
  try {
    const deadline = Date.now() + GITEA_TEAM_SYNC_BUDGET_MS
    const result = await enqueueTeamSync(p.id, () =>
      syncTeam(orm, ctx.deps.secretBox, p.id, { deadline, createTeam: false }),
    )
    if (!result.error && outboxRevision !== null)
      await settleGiteaSync(orm, 'team', p.id, outboxRevision)
    giteaSyncError = result.error?.message ?? null
  } catch (error) {
    console.error('[gitea] 删除团队后同步异常', { teamId: p.id, error })
    giteaSyncError = 'Gitea 同步未完成，请稍后重试'
  }
  return { deleted: true, giteaSyncError }
}

const teamAddMember: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      teamId: IdSchema,
      userId: IdSchema,
    }),
    raw,
  )
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canGovernTeam(orm, actor, p.teamId))) teamPermissionDenied()
  const [team] = await orm.select().from(teams).where(eq(teams.id, p.teamId)).limit(1)
  if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
  if (p.userId === Number(team.ownerUserId))
    throw new RpcError('InvalidParams', '该用户是团队负责人，无需加入成员')
  const [user] = await orm
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, p.userId))
    .limit(1)
  if (!user) objectNotFound('user', p.userId)
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  let outboxRevision: number | null = null
  await orm.transaction(async (tx) => {
    const [lockedTeam] = await tx
      .select({
        ownerUserId: teams.ownerUserId,
        deletedAt: teams.deletedAt,
        isSystem: teams.isSystem,
      })
      .from(teams)
      .where(eq(teams.id, p.teamId))
      .for('update')
      .limit(1)
    if (!lockedTeam || lockedTeam.deletedAt !== null || lockedTeam.isSystem)
      objectNotFound('team', p.teamId)
    if (Number(lockedTeam.ownerUserId) === p.userId)
      throw new RpcError('InvalidParams', '该用户是团队负责人，无需加入成员')
    const [existing] = await tx
      .select({ id: teamMembers.id })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, p.teamId), eq(teamMembers.userId, p.userId)))
      .limit(1)
    if (!existing) {
      await tx.insert(teamMembers).values({
        teamId: p.teamId,
        userId: p.userId,
        createdAt: at,
        updatedAt: at,
      })
      await recordAudit(tx, {
        action: 'team/addMember',
        targetType: 'team',
        targetId: p.teamId,
        targetName: team.name,
        actor: auditActor,
        after: { userId: p.userId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      outboxRevision = await enqueueGiteaSync(tx, 'team', p.teamId)
    }
  })
  clearRepoVisibilityCache(p.userId)
  // 重复加已存在成员也保留既有“立即同步一次”的语义；只有真实变化才登记待办。
  const revision = outboxRevision
  void scheduleTeamSync(orm, ctx.deps.secretBox, p.teamId)
    .then(async (result) => {
      if (!result.error && revision !== null) await settleGiteaSync(orm, 'team', p.teamId, revision)
    })
    .catch(logTeamSyncError)
  return { teamId: p.teamId, userId: p.userId }
}

const teamRemoveMember: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema, userId: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (p.userId === actor.userId) {
    // 成员可以自己退出团队；移除他人仍要求负责人。
    if (!(await canReadTeam(orm, actor, p.teamId))) teamPermissionDenied()
  } else {
    if (!(await canGovernTeam(orm, actor, p.teamId))) teamPermissionDenied()
  }
  const auditActor = await requireAuditActor(ctx)
  let outboxRevision: number | null = null
  const result = await ctx.deps.committedChanges.transaction(orm, async (tx, changes) => {
    const [team] = await tx.select().from(teams).where(eq(teams.id, p.teamId)).for('update')
    if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
    if (p.userId === Number(team.ownerUserId))
      throw new RpcError('InvalidParams', '不能移除团队负责人；请先转移负责人')
    const deleted = await tx
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, p.teamId), eq(teamMembers.userId, p.userId)))
      .returning({ id: teamMembers.id })
    if (deleted.length > 0)
      await recordAudit(tx, {
        action: 'team/removeMember',
        targetType: 'team',
        targetId: p.teamId,
        targetName: team.name,
        actor: auditActor,
        before: { userId: p.userId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    if (deleted.length > 0) outboxRevision = await enqueueGiteaSync(tx, 'team', p.teamId)
    const revoked =
      deleted.length > 0
        ? await revokeUserFromOpenTasks(tx, changes, {
            userId: p.userId,
            at: now(),
            teamIds: [p.teamId],
          })
        : { taskIds: [], sessionIds: [] }
    return { removed: deleted.length > 0, ...revoked }
  })
  if (result.removed) ctx.deps.accessChanges.publish([p.userId])
  if (result.removed && outboxRevision !== null) {
    const revision = outboxRevision
    void scheduleTeamSync(orm, ctx.deps.secretBox, p.teamId)
      .then(async (result) => {
        if (!result.error) await settleGiteaSync(orm, 'team', p.teamId, revision)
      })
      .catch(logTeamSyncError)
  }
  clearRepoVisibilityCache(p.userId)
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return { removed: result.removed }
}

const teamGiteaAccess: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema }), raw)
  if (!ctx.humanPrincipal) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!(await canReadTeam(orm, actor, p.teamId))) teamPermissionDenied()
  const [team] = await orm.select().from(teams).where(eq(teams.id, p.teamId)).limit(1)
  if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
  return await readTeamGiteaAccess(orm, ctx.deps.secretBox, p.teamId, {
    deadline: Date.now() + GITEA_TEAM_ACCESS_BUDGET_MS,
  })
}

const teamSyncGiteaAccess: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema }), raw)
  if (!ctx.humanPrincipal) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!(await canGovernTeam(orm, actor, p.teamId))) teamPermissionDenied()
  const [team] = await orm.select().from(teams).where(eq(teams.id, p.teamId)).limit(1)
  if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
  const result = await syncTeamAccessNow(orm, ctx.deps.secretBox, p.teamId)
  return {
    ok: result.error === null,
    teamCreated: result.teamCreated,
    membersAdded: result.membersAdded,
    membersRemoved: result.membersRemoved,
    reposAttached: result.reposAttached,
    staleReposRemoved: result.staleReposRemoved,
    pendingLogins: result.pendingLogins,
    error: result.error,
  }
}

const teamAddAgent: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema, agentId: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canReadTeam(orm, actor, p.teamId))) teamPermissionDenied()
  const auditActor = await requireAuditActor(ctx)
  const added = await orm.transaction(async (tx) => {
    const [team] = await tx.select().from(teams).where(eq(teams.id, p.teamId)).for('update')
    if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
    await assertUsableAgent(tx, p.agentId)
    const [owner] = await tx
      .select({ ownerUserId: computers.ownerUserId })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .where(eq(agents.id, p.agentId))
      .limit(1)
    if (!owner || Number(owner.ownerUserId) !== actor.userId)
      throw new RpcError('PermissionDenied', '只能将自己的智能体加入团队')
    const current = numberArray(team.agentIds)
    if (current.includes(p.agentId)) return false
    const next = [...new Set([...current, p.agentId])].sort((a, b) => a - b)
    await tx.update(teams).set({ agentIds: next, updatedAt: now() }).where(eq(teams.id, p.teamId))
    await recordAudit(tx, {
      action: 'team/addAgent',
      targetType: 'team',
      targetId: p.teamId,
      targetName: team.name,
      actor: auditActor,
      after: { agentId: p.agentId },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  return { teamId: p.teamId, agentId: p.agentId, added }
}

const teamRemoveAgent: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema, agentId: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canReadTeam(orm, actor, p.teamId))) teamPermissionDenied()
  const [agentOwner] = await orm
    .select({ ownerUserId: computers.ownerUserId })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(eq(agents.id, p.agentId))
    .limit(1)
  if (!agentOwner) objectNotFound('agent', p.agentId)
  if (Number(agentOwner.ownerUserId) !== actor.userId) {
    if (!(await canGovernTeam(orm, actor, p.teamId))) teamPermissionDenied()
    if (!ctx.humanPrincipal && actor.privileged !== true)
      throw new RpcError('PermissionDenied', '该操作需要用户成员或特权执行者')
  }
  const auditActor = await requireAuditActor(ctx)
  const removed = await orm.transaction(async (tx) => {
    const [team] = await tx.select().from(teams).where(eq(teams.id, p.teamId)).for('update')
    if (!team || team.deletedAt !== null || team.isSystem) objectNotFound('team', p.teamId)
    const current = numberArray(team.agentIds)
    if (!current.includes(p.agentId)) return false
    const next = current.filter((id) => id !== p.agentId)
    await tx.update(teams).set({ agentIds: next, updatedAt: now() }).where(eq(teams.id, p.teamId))
    await recordAudit(tx, {
      action: 'team/removeAgent',
      targetType: 'team',
      targetId: p.teamId,
      targetName: team.name,
      actor: auditActor,
      before: { agentId: p.agentId },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  return { teamId: p.teamId, agentId: p.agentId, removed }
}

export function registerTeamRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'team/create': teamCreate,
    'team/list': teamList,
    'team/get': teamGet,
    'team/update': teamUpdate,
    'team/delete': teamDelete,
    'team/addMember': teamAddMember,
    'team/removeMember': teamRemoveMember,
    'team/giteaAccess': teamGiteaAccess,
    'team/syncGiteaAccess': teamSyncGiteaAccess,
    'team/addAgent': teamAddAgent,
    'team/removeAgent': teamRemoveAgent,
  }))
    register(method, handler)
}

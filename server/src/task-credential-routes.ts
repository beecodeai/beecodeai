import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, numberArray, objectNotFound, parse, stamp } from './business-shared.js'
import { judgeCredentialAccess } from './credential-access.js'
import { credentials, sessions, tasks, teams, users } from './db/schema.js'
import { isPrivilegedExecutorTask } from './privileged-executor.js'
import { isParentExecutorOf } from './request-author-context.js'
import { assertTaskAccess, requireResourceActor } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
import { mergeCredentialIds, resolveAuthorizableCredentialIds } from './task-credentials.js'
import type { TaskTransaction } from './task-events.js'

type TaskCredentialSource = 'auto' | 'team' | 'personal' | 'task'

/**
 * 任务凭证卡：只返回 tasks.credentialIds 中未删、且团队未删的凭证。
 * 归属/可用判定复用 judgeCredentialAccess；available=false 时 availableReason 给出原因。
 */
export const taskGetCredentials: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ id: z.number().int().positive() }), raw)
  const db = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const task = await assertTaskAccess(db, actor, input.id)
  const ids = [...new Set(numberArray(task.credentialIds))]
  if (ids.length === 0) return { items: [] }
  const rows = await db
    .select()
    .from(credentials)
    .where(and(inArray(credentials.id, ids), isNull(credentials.deletedAt)))
  if (rows.length === 0) return { items: [] }
  const rowsById = new Map(rows.map((row) => [Number(row.id), row]))
  const teamIds = [
    ...new Set(
      rows
        .map((row) => (row.teamId === null ? null : Number(row.teamId)))
        .filter((id): id is number => id !== null),
    ),
  ]
  const personalOwnerIds = [
    ...new Set(
      rows
        .filter(
          (row) =>
            row.teamId === null &&
            row.taskId === null &&
            row.ownerUserId !== null &&
            row.ownerUserId !== undefined,
        )
        .map((row) => Number(row.ownerUserId)),
    ),
  ]
  const [teamRows, activeOwnerRows] = await Promise.all([
    teamIds.length
      ? db
          .select({ id: teams.id, name: teams.name, deletedAt: teams.deletedAt })
          .from(teams)
          .where(inArray(teams.id, teamIds))
      : Promise.resolve([] as Array<{ id: unknown; name: unknown; deletedAt: unknown }>),
    personalOwnerIds.length
      ? db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, personalOwnerIds), eq(users.status, 'active')))
      : Promise.resolve([] as Array<{ id: unknown }>),
  ])
  const liveTeams = new Set(
    teamRows.filter((row) => row.deletedAt === null).map((row) => Number(row.id)),
  )
  const teamNameById = new Map(teamRows.map((row) => [Number(row.id), String(row.name)]))
  const activeOwners = new Set(activeOwnerRows.map((row) => Number(row.id)))
  const items: Array<{
    id: number
    name: string
    source: TaskCredentialSource
    teamName: string | null
    available: boolean
    availableReason: string | null
  }> = []
  for (const id of ids) {
    const row = rowsById.get(id)
    if (!row) continue
    // 团队已删 = 凭证已删：不返回条目（不再用 team_deleted 徽标展示）。
    if (row.teamId !== null && row.teamId !== undefined && !liveTeams.has(Number(row.teamId)))
      continue
    const verdict = judgeCredentialAccess(row, {
      declared: true,
      taskId: input.id,
      taskOpen: task.status === 'open',
      teamDeleted: false,
      ownerUserActive: activeOwners.has(Number(row.ownerUserId)),
      deleted: false,
    })
    const source: TaskCredentialSource =
      verdict.kind === 'task'
        ? 'task'
        : verdict.kind === 'personal'
          ? 'personal'
          : row.autoMaterialize
            ? 'auto'
            : 'team'
    items.push({
      id,
      name: String(row.name),
      source,
      teamName:
        row.teamId === null || row.teamId === undefined
          ? null
          : (teamNameById.get(Number(row.teamId)) ?? null),
      available: verdict.usable,
      availableReason: verdict.reason,
    })
  }
  return { items }
}
/**
 * Agent 改任务凭证声明的授权判定（单一实现）。
 *
 * - 特权执行者：沿用既有权限（任务负责人范围），可跨任务；
 * - 父任务在岗 executor：只能改直属、open 子任务的声明，且凭证必须已在父任务声明；
 * - 其余 Agent：拒绝。
 *
 * Human 不经过这里；方法级 gate 已放开，角色判定必须在本函数里兜住。
 */
async function assertAgentMayChangeTaskCredential(
  tx: TaskTransaction,
  ctx: HandlerCtx,
  targetTask: typeof tasks.$inferSelect,
  credentialId: number,
  action: 'authorize' | 'revoke',
): Promise<void> {
  const agent = ctx.agentPrincipal
  if (!agent) return
  const [authorTask] = await tx.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1)
  if (!authorTask) objectNotFound('task', agent.taskId)
  if (isPrivilegedExecutorTask(authorTask, agent.agentId)) return
  const author = { type: 'agent' as const, id: agent.agentId, taskId: agent.taskId }
  if (!isParentExecutorOf(author, authorTask, targetTask)) {
    throw new RpcError(
      'PermissionDenied',
      action === 'authorize'
        ? '只有用户、特权执行者或父任务执行者可以授权凭证'
        : '只有用户、特权执行者或父任务执行者可以撤回凭证',
    )
  }
  if (!authorTask.credentialIds.includes(credentialId)) {
    throw new RpcError(
      'PermissionDenied',
      action === 'authorize'
        ? '该凭证未授权给父任务，不能授权给子任务'
        : '该凭证未授权给父任务，不能从子任务撤回',
    )
  }
}

export const taskAuthorizeCredential: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能授权凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(and(eq(credentials.id, input.credentialId), isNull(credentials.deletedAt)))
      .limit(1)
    if (!credential) objectNotFound('credential', input.credentialId)
    if (credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证创建即授权，不能再次授权')
    await assertAgentMayChangeTaskCredential(tx, ctx, task, input.credentialId, 'authorize')
    await resolveAuthorizableCredentialIds(tx, {
      taskId: input.taskId,
      ids: [input.credentialId],
      actor,
    })
    // 行锁只为本任务 credentialIds 的读改写；删除凭证不回写数组，并发最多留下悬空 id，读侧会过滤。
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (locked.credentialIds.includes(input.credentialId)) return
    const next = mergeCredentialIds(locked.credentialIds, [input.credentialId])
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/authorizeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  return { taskId: input.taskId, credentialId: input.credentialId, authorized: true }
}

export const taskRevokeCredential: RpcHandler = async (ctx, raw) => {
  const input = parse(z.object({ taskId: IdSchema, credentialId: IdSchema }), raw)
  const orm = ctx.deps.db.orm
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    const task = await assertTaskAccess(tx, actor, input.taskId)
    if (task.status !== 'open') throw new RpcError('InvalidParams', '任务已关闭，不能撤回凭证')
    const [credential] = await tx
      .select({ id: credentials.id, taskId: credentials.taskId })
      .from(credentials)
      .where(and(eq(credentials.id, input.credentialId), isNull(credentials.deletedAt)))
      .limit(1)
    if (credential && credential.taskId !== null)
      throw new RpcError('InvalidParams', '任务临时凭证请使用 credential/delete 删除')
    await assertAgentMayChangeTaskCredential(tx, ctx, task, input.credentialId, 'revoke')
    const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
    if (!locked) objectNotFound('task', input.taskId)
    if (!locked.credentialIds.includes(input.credentialId)) return
    const next = locked.credentialIds.filter((id) => Number(id) !== input.credentialId)
    await tx
      .update(tasks)
      .set({ credentialIds: next, updatedAt: stamp() })
      .where(eq(tasks.id, input.taskId))
    await recordAudit(tx, {
      action: 'task/revokeCredential',
      targetType: 'credential',
      targetId: input.credentialId,
      targetName: null,
      actor: auditActor,
      before: { credentialIds: locked.credentialIds },
      after: { credentialIds: next },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  })
  const computers = [
    ...new Set(
      (
        await orm
          .select({ computerId: sessions.computerId })
          .from(sessions)
          .where(eq(sessions.taskId, input.taskId))
      ).map((row) => Number(row.computerId)),
    ),
  ]
  for (const computerId of computers) {
    void ctx.deps.daemonClient
      .credentialCleanup(computerId, input.taskId, input.credentialId, ctx.requestId)
      .catch((error) => {
        console.error('[task/revokeCredential] daemon cleanup failed', {
          computerId,
          taskId: input.taskId,
          credentialId: input.credentialId,
          error: String(error),
        })
      })
  }
  return { taskId: input.taskId, credentialId: input.credentialId, revoked: true }
}

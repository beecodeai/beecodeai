import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import { recordAuditStandalone, requireAuditActor } from './audit.js'
import { getRow, IdSchema, objectNotFound, parse, sql } from './business-shared.js'
import { assertCanReadCredential, requireActor } from './credential-policy.js'
import { detailResponse, summariesFor } from './credential-summary.js'
import { agents, auditEvents, computers, credentialFiles, credentials, tasks } from './db/schema.js'
import { visibleTeamIds } from './repo-visibility.js'
import { assertHumanOrPrivilegedOrDeclared, assertTaskAccess } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'
import { taskRepoNotDeleted } from './task-visibility.js'

export const credentialGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertHumanOrPrivilegedOrDeclared(ctx, p.id)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const row = await getRow(orm, 'credentials', p.id)
  if (!row) objectNotFound('credential', p.id)
  await assertCanReadCredential(orm, actor, row)
  return detailResponse(orm, row, ctx.deps.secretBox)
}

/** 唯一明文出口：envText + 文件正文；权限与 get 一致。 */
export const credentialReveal: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertHumanOrPrivilegedOrDeclared(ctx, p.id)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const row = await getRow(orm, 'credentials', p.id)
  if (!row) objectNotFound('credential', p.id)
  await assertCanReadCredential(orm, actor, row)
  const files = await orm
    .select({
      id: credentialFiles.id,
      name: credentialFiles.name,
      content: credentialFiles.content,
      contentEncoding: credentialFiles.contentEncoding,
    })
    .from(credentialFiles)
    .where(eq(credentialFiles.credentialId, p.id))
    .orderBy(asc(credentialFiles.name))
  const payload = {
    id: Number(row.id),
    envText: box.open(SECRET_AAD.credentialsEnvText, String(row.envText)),
    files: files.map((file) => ({
      id: Number(file.id),
      name: String(file.name),
      content: box.open(SECRET_AAD.credentialFilesContent, String(file.content)),
      contentEncoding: String(file.contentEncoding),
    })),
    updatedAt: Number(row.updatedAt),
  }
  await recordAuditStandalone(orm, {
    action: 'credential/reveal',
    targetType: 'credential',
    targetId: p.id,
    targetName: String(row.name),
    actor: auditActor,
    after: {},
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return payload
}

export const credentialList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: z.never().optional() }).optional(), raw)
  void p
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  // 软删=删除：列表只读未删凭证；超管也只多"看所有人的个人凭证"，不再有含已删行的分支。
  const teamIds = [...(await visibleTeamIds(orm, actor))]
  // 任务凭证用相关子查询判任务是否仍在未删库里，避免把全量任务 id 拉进内存。
  const taskVisible = teamIds.length
    ? exists(
        orm
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.id, credentials.taskId),
              inArray(tasks.teamId, teamIds),
              taskRepoNotDeleted(orm),
              actor.isSuperAdmin ? undefined : eq(credentials.createdByUserId, actor.userId),
            ),
          ),
      )
    : undefined
  const conditions = [isNull(credentials.deletedAt)]
  const scope = or(
    actor.isSuperAdmin
      ? isNotNull(credentials.ownerUserId)
      : eq(credentials.ownerUserId, actor.userId),
    teamIds.length ? inArray(credentials.teamId, teamIds) : undefined,
    taskVisible,
  )
  if (scope) conditions.push(scope)
  const rows = await orm
    .select()
    .from(credentials)
    .where(and(...conditions))
    .orderBy(asc(credentials.name), asc(credentials.id))
  const items = await summariesFor(orm, rows, ctx.deps.secretBox)
  return { items }
}

export const credentialUsage: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      credentialId: IdSchema.optional(),
      taskId: IdSchema.optional(),
      limit: z.number().int().positive().max(100).optional(),
    }),
    raw,
  )
  if ((p.credentialId === undefined) === (p.taskId === undefined))
    throw new RpcError('InvalidParams', 'credentialId 与 taskId 必须且只能传一个')
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const limit = p.limit ?? 20
  if (p.credentialId !== undefined) {
    const row = await getRow(orm, 'credentials', p.credentialId)
    if (!row) objectNotFound('credential', p.credentialId)
    await assertCanReadCredential(orm, actor, row)
  } else {
    await assertTaskAccess(orm, actor, p.taskId!)
  }
  const rows = await orm
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, 'daemon/credential/materialize'),
        p.credentialId !== undefined
          ? eq(auditEvents.targetId, String(p.credentialId))
          : eq(auditEvents.actorTaskId, p.taskId!),
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit)
  const taskIds = [...new Set(rows.map((row) => Number(row.actorTaskId)).filter((id) => id > 0))]
  const agentIds = [...new Set(rows.map((row) => Number(row.actorAgentId)).filter((id) => id > 0))]
  const [taskRows, agentRows] = await Promise.all([
    taskIds.length
      ? orm
          .select({ id: tasks.id, title: tasks.title })
          .from(tasks)
          .where(and(inArray(tasks.id, taskIds), taskRepoNotDeleted(orm)))
      : Promise.resolve([]),
    agentIds.length
      ? orm
          .select({ id: agents.id, name: agents.name, computerId: agents.computerId })
          .from(agents)
          .where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt)))
      : Promise.resolve([]),
  ])
  const taskTitleById = new Map(taskRows.map((row) => [Number(row.id), String(row.title)]))
  const agentById = new Map(agentRows.map((row) => [Number(row.id), row]))
  const computerIds = [
    ...new Set(agentRows.map((row) => Number(row.computerId)).filter((id) => Number.isInteger(id))),
  ]
  const computerRows = computerIds.length
    ? await orm
        .select({ id: computers.id, name: computers.name })
        .from(computers)
        .where(and(inArray(computers.id, computerIds), isNull(computers.deletedAt)))
    : []
  const computerNameById = new Map(computerRows.map((row) => [Number(row.id), String(row.name)]))
  return {
    items: rows.map((row) => {
      const after = (row.after ?? {}) as Record<string, unknown>
      const agentId = row.actorAgentId === null ? null : Number(row.actorAgentId)
      const agent = agentId === null ? undefined : agentById.get(agentId)
      const computerId =
        after.computerId === undefined || after.computerId === null
          ? agent === undefined
            ? null
            : Number(agent.computerId)
          : Number(after.computerId)
      return {
        id: Number(row.id),
        createdAt: Number(row.createdAt),
        credentialId: Number(row.targetId),
        credentialName: row.targetName === null ? null : String(row.targetName),
        outcome: String(row.outcome),
        errorCode: row.errorCode === null ? null : String(row.errorCode),
        errorMessage: row.errorMessage === null ? null : String(row.errorMessage),
        taskId: row.actorTaskId === null ? null : Number(row.actorTaskId),
        taskTitle:
          row.actorTaskId === null ? null : (taskTitleById.get(Number(row.actorTaskId)) ?? null),
        agentId,
        agentName:
          agent === undefined
            ? row.actorName === null
              ? null
              : String(row.actorName)
            : String(agent.name),
        computerId: Number.isInteger(computerId) ? computerId : null,
        computerName:
          Number.isInteger(computerId) && computerId !== null
            ? (computerNameById.get(computerId) ?? null)
            : null,
      }
    }),
  }
}

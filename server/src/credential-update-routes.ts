import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditFields, putChanged, recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, numberArray, objectNotFound, parse, sql, stamp } from './business-shared.js'
import { normalizeDisplayName } from './credential-file-name.js'
import {
  activeCredential,
  assertCanManage,
  assertNotFrozen,
  assertNotTaskScoped,
  type HandlerCtx,
  requireActor,
  scopeOf,
} from './credential-policy.js'
import { summaryById } from './credential-summary.js'
import {
  applyWriteFileOps,
  credentialWriteSchema,
  fileWrites,
  resolveEnvTextWrite,
  validateEnvText,
} from './credential-write.js'
import { credentials, tasks } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { isPrivilegedExecutorByTask } from './privileged-executor.js'
import { canReadTeam } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'

const AUDIT_TEXT_MAX = 1000

/** 审计里非敏感文本的存储上限（只截断存储，不截断比较）。 */
function auditText(value: string): string {
  return value.length > AUDIT_TEXT_MAX ? value.slice(0, AUDIT_TEXT_MAX) : value
}

type CredentialUpdateTask = {
  credentialIds: number[]
}

/**
 * credential/update 的 Agent 写入门（Boss 2026-11-01：在岗 executor 可更新当前任务可见的凭证）。
 *
 * Human 与特权执行者返回 null，沿用既有 assertCanManage/assertNotFrozen 的范围；任务在岗 executor
 * 返回任务凭证声明集，调用方在读取凭证之前用 tasks.credentialIds 判定「当前任务可见」——跨团队的团队凭证、
 * 任务里声明的个人凭证都算。其余 Agent 一律 403，且在读取凭证之前拒绝。
 *
 * 在岗 = 任务 open ∧ 本人是 executorAgentId ∧ 本人仍在 agentIds（停用成员在 pausedAgentIds）。
 */
async function resolveCredentialUpdateTask(ctx: HandlerCtx): Promise<CredentialUpdateTask | null> {
  const agent = ctx.agentPrincipal
  if (!agent) return null
  const orm = ctx.deps.db.orm
  if (await isPrivilegedExecutorByTask(orm, agent.agentId, agent.taskId)) return null
  const [task] = await orm
    .select({
      status: tasks.status,
      executorAgentId: tasks.executorAgentId,
      agentIds: tasks.agentIds,
      credentialIds: tasks.credentialIds,
    })
    .from(tasks)
    .where(eq(tasks.id, agent.taskId))
    .limit(1)
  if (
    task?.status === 'open' &&
    Number(task.executorAgentId) === agent.agentId &&
    task.agentIds.includes(agent.agentId)
  )
    return { credentialIds: numberArray(task.credentialIds) }
  throw new RpcError('PermissionDenied', '该操作需要用户成员、本任务在岗执行者或特权执行者')
}

export const credentialUpdate: RpcHandler = async (ctx, raw) => {
  const executorTask = await resolveCredentialUpdateTask(ctx)
  const p = parse(
    z.object({
      id: IdSchema,
      ...credentialWriteSchema,
      teamId: IdSchema.optional(),
      autoMaterialize: z.boolean().optional(),
      expectedUpdatedAt: z.number().int().nonnegative().optional(),
    }),
    raw,
  )
  // 可见判定放在任何凭证查询之前：非声明 id 一律 403，不用 404/400 的差异暴露凭证是否存在。
  if (executorTask !== null && !executorTask.credentialIds.includes(p.id))
    throw new RpcError('PermissionDenied', '任务执行者只能更新本任务可见的凭证')
  validateEnvText(p.envText)
  const nextEnvPlain = resolveEnvTextWrite(p.envText)
  const nextDisplayName = p.name === undefined ? undefined : normalizeDisplayName(p.name)
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.instructions === undefined &&
    nextEnvPlain === undefined &&
    p.files === undefined &&
    p.upsertFiles === undefined &&
    p.removeFiles === undefined &&
    p.teamId === undefined &&
    p.autoMaterialize === undefined
  )
    throw new RpcError('InvalidParams', '请求内容为空')
  const files = fileWrites(p.files)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const current = await activeCredential(orm, p.id)
  assertNotTaskScoped(current)
  const currentTeamId =
    current.teamId === null || current.teamId === undefined ? null : Number(current.teamId)
  if (executorTask !== null) {
    // 写范围已在上方按 tasks.credentialIds 判定；这里只挡结构字段：归属和自动带上属于团队治理。
    if (p.teamId !== undefined && p.teamId !== currentTeamId)
      throw new RpcError('PermissionDenied', '任务执行者不能转移凭证归属')
    if (p.autoMaterialize !== undefined)
      throw new RpcError('PermissionDenied', '任务执行者不能修改凭证的自动带上设置')
  } else {
    await assertCanManage(orm, actor, current)
  }
  await assertNotFrozen(orm, actor, current)
  if (p.autoMaterialize !== undefined && scopeOf(current) !== 'team')
    throw new RpcError('InvalidParams', '只有团队凭证可以切换自动带上')
  const changesTeam = p.teamId !== undefined && p.teamId !== currentTeamId
  if (changesTeam) {
    // 归属只允许个人 → 团队、团队 → 团队；与旧版一致，不支持团队 → 个人。
    if (!(await canReadTeam(orm, actor, p.teamId!)))
      throw new RpcError('PermissionDenied', '你没有目标团队的权限')
  }
  const sealedEnvText =
    nextEnvPlain !== undefined &&
    box.contentChanged(SECRET_AAD.credentialsEnvText, String(current.envText), nextEnvPlain)
      ? box.seal(SECRET_AAD.credentialsEnvText, nextEnvPlain)
      : undefined
  const time = stamp()
  try {
    await orm.transaction(async (tx) => {
      const condition =
        p.expectedUpdatedAt !== undefined
          ? and(
              eq(credentials.id, p.id),
              isNull(credentials.deletedAt),
              eq(credentials.updatedAt, p.expectedUpdatedAt),
            )
          : and(eq(credentials.id, p.id), isNull(credentials.deletedAt))
      const [updated] = await tx
        .update(credentials)
        .set({
          ...(nextDisplayName !== undefined ? { name: nextDisplayName } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
          ...(sealedEnvText === undefined ? {} : { envText: sealedEnvText }),
          ...(changesTeam
            ? { teamId: p.teamId, ownerUserId: null, autoMaterialize: false }
            : p.autoMaterialize === undefined
              ? {}
              : { autoMaterialize: p.autoMaterialize }),
          updatedAt: time,
        })
        .where(condition)
        .returning({ id: credentials.id })
      if (!updated) {
        if (p.expectedUpdatedAt !== undefined)
          throw new RpcError('ObjectModified', '凭证已被其他终端修改，请刷新后重试')
        objectNotFound('credential', p.id)
      }
      const filesChanged = await applyWriteFileOps(tx, p.id, p, files, time, box)
      const before: AuditFields = {}
      const after: AuditFields = {}
      putChanged(before, after, 'name', String(current.name), nextDisplayName)
      putChanged(before, after, 'description', String(current.description ?? ''), p.description)
      if (p.instructions !== undefined && p.instructions !== String(current.instructions ?? '')) {
        before.instructions = auditText(String(current.instructions ?? ''))
        after.instructions = auditText(p.instructions)
      }
      if (sealedEnvText !== undefined) after.envTextChanged = true
      if (filesChanged) after.filesChanged = true
      if (changesTeam) {
        before.teamId = currentTeamId
        after.teamId = p.teamId ?? null
        if (current.autoMaterialize === true) {
          before.autoMaterialize = true
          after.autoMaterialize = false
        }
      } else {
        putChanged(
          before,
          after,
          'autoMaterialize',
          current.autoMaterialize === true,
          p.autoMaterialize,
        )
      }
      if (Object.keys(before).length === 0 && Object.keys(after).length === 0) return
      await recordAudit(tx, {
        action: 'credential/update',
        targetType: 'credential',
        targetId: p.id,
        targetName: nextDisplayName ?? String(current.name),
        actor: auditActor,
        before,
        after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return summaryById(orm, p.id, box)
}

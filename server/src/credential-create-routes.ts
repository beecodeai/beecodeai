import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit, requireAuditActor } from './audit.js'
import { IdSchema, NameSchema, objectNotFound, parse, sql, stamp } from './business-shared.js'
import { normalizeDisplayName, temporaryCredentialFileName } from './credential-file-name.js'
import { requireActor } from './credential-policy.js'
import { summaryById } from './credential-summary.js'
import {
  credentialFilesSchema,
  fileWrites,
  replaceFiles,
  validateEnvText,
  validateFileContent,
} from './credential-write.js'
import { credentialFiles, credentials, tasks } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { canReadTeam } from './repo-visibility.js'
import { assertTaskAccess } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'
import { mergeCredentialIds } from './task-credentials.js'

const TEMPORARY_CREDENTIAL_INSTRUCTIONS = '临时凭证仅在本任务内使用，任务关闭后自动删除。'

export const credentialCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      scope: z.enum(['personal', 'team', 'task']),
      teamId: IdSchema.optional(),
      taskId: IdSchema.optional(),
      name: NameSchema,
      description: z.string().optional(),
      instructions: z.string().optional(),
      envText: z.string().optional(),
      files: credentialFilesSchema,
    }),
    raw,
  )
  validateEnvText(p.envText)
  const scope = p.scope
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  if (scope === 'personal') {
    if (!ctx.humanPrincipal && actor.privileged !== true)
      throw new RpcError('InvalidParams', 'Agent 不能创建个人凭证')
    if (p.teamId !== undefined || p.taskId !== undefined)
      throw new RpcError('InvalidParams', '个人凭证不能同时指定 teamId/taskId')
  } else if (scope === 'team') {
    if (p.teamId === undefined) throw new RpcError('InvalidParams', 'team 归属必须指定 teamId')
    if (p.taskId !== undefined) throw new RpcError('InvalidParams', 'team 归属不能指定 taskId')
  } else {
    if (p.taskId === undefined) throw new RpcError('InvalidParams', 'task 归属必须指定 taskId')
    if (p.teamId !== undefined) throw new RpcError('InvalidParams', 'task 归属不能指定 teamId')
    if (ctx.agentPrincipal && p.taskId !== ctx.agentPrincipal.taskId)
      throw new RpcError('PermissionDenied', '只能为当前任务创建临时凭证')
  }
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = actor.userId
  const displayName = normalizeDisplayName(String(p.name ?? ''))
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      let task: typeof tasks.$inferSelect | undefined
      if (scope === 'team') {
        if (!(await canReadTeam(tx, actor, p.teamId!)))
          throw new RpcError('PermissionDenied', '你没有该团队的权限')
        // Agent 显式建团队凭证：创建即并入当前任务；人类不自动并入。
        if (ctx.agentPrincipal) {
          task = await assertTaskAccess(tx, actor, ctx.agentPrincipal.taskId)
          if (task.status !== 'open')
            throw new RpcError('InvalidParams', '任务已关闭，不能创建并授权凭证')
        }
      }
      if (scope === 'task') {
        task = await assertTaskAccess(tx, actor, p.taskId!)
        if (task.status !== 'open')
          throw new RpcError('InvalidParams', '任务已关闭，不能创建临时凭证')
      }
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: p.description ?? '',
          instructions: p.instructions ?? '',
          envText: box.seal(SECRET_AAD.credentialsEnvText, p.envText ?? ''),
          ownerUserId: scope === 'personal' ? creatorUserId : null,
          teamId: scope === 'team' ? p.teamId! : null,
          taskId: scope === 'task' ? p.taskId! : null,
          autoMaterialize: false,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      const writes = fileWrites(p.files)
      if (writes !== undefined) await replaceFiles(tx, created.id, writes, time, box)
      if (task) {
        const [locked] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for('update')
        if (!locked) objectNotFound('task', task.id)
        await tx
          .update(tasks)
          .set({
            credentialIds: mergeCredentialIds(locked.credentialIds, [created.id]),
            updatedAt: time,
          })
          .where(eq(tasks.id, task.id))
      }
      await recordAudit(tx, {
        action: 'credential/create',
        targetType: 'credential',
        targetId: created.id,
        targetName: displayName,
        actor: auditActor,
        after: {
          name: displayName,
          scope,
          teamId: scope === 'team' ? p.teamId! : null,
          taskId: scope === 'task' ? p.taskId! : null,
          ...(task ? { authorizedTaskId: task.id } : {}),
        },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return summaryById(orm, credentialId, box)
}

export const credentialCreateTemporary: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: IdSchema,
      name: z.string().max(255),
      content: z.string(),
      contentEncoding: z.enum(['utf8', 'base64']),
    }),
    raw,
  )
  if (ctx.agentPrincipal && p.taskId !== ctx.agentPrincipal.taskId)
    throw new RpcError('PermissionDenied', '只能为当前任务创建临时凭证')
  const sizeBytes = validateFileContent(p.content, p.contentEncoding)
  if (sizeBytes === 0) throw new RpcError('InvalidParams', '凭证文件不能为空')
  const displayName = normalizeDisplayName(p.name)
  const fileName = temporaryCredentialFileName(displayName)
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = actor.userId
  const time = stamp()
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      const task = await assertTaskAccess(tx, actor, p.taskId)
      if (task.status !== 'open') throw new RpcError('ObjectInUse', '临时凭证需要打开的任务')
      const [created] = await tx
        .insert(credentials)
        .values({
          name: displayName,
          description: '',
          instructions: TEMPORARY_CREDENTIAL_INSTRUCTIONS,
          envText: box.seal(SECRET_AAD.credentialsEnvText, ''),
          ownerUserId: null,
          teamId: null,
          taskId: p.taskId,
          autoMaterialize: false,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      await tx.insert(credentialFiles).values({
        credentialId: created.id,
        name: fileName,
        content: box.seal(SECRET_AAD.credentialFilesContent, p.content),
        contentEncoding: p.contentEncoding,
        sizeBytes,
        createdAt: time,
        updatedAt: time,
      })
      const [locked] = await tx.select().from(tasks).where(eq(tasks.id, p.taskId)).for('update')
      if (!locked) objectNotFound('task', p.taskId)
      await tx
        .update(tasks)
        .set({
          credentialIds: mergeCredentialIds(locked.credentialIds, [created.id]),
          updatedAt: time,
        })
        .where(eq(tasks.id, p.taskId))
      await recordAudit(tx, {
        action: 'credential/createTemporary',
        targetType: 'credential',
        targetId: created.id,
        targetName: displayName,
        actor: auditActor,
        after: { name: displayName, taskId: p.taskId, sizeBytes },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return { credentialId, name: displayName, sizeBytes, createdAt: time }
}

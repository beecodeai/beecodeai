import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditFields, recordAudit, requireAuditActor } from './audit.js'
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
import { credentials, modelProviders, tasks } from './db/schema.js'
import { providerModelApis } from './model-config.js'
import { mapPostgresError } from './postgres-errors.js'
import { canReadTeam } from './repo-visibility.js'
import { assertTaskAccess } from './resource-access.js'
import { type HandlerCtx, RpcError, type RpcHandler } from './rpc.js'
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

type TaskTemporaryCredentialInput = {
  taskId: number
  displayName: string
  instructions: string
  envText: string
  files: Array<{ name: string; content: string; contentEncoding: 'utf8' | 'base64' }>
  audit: { action: string; after: AuditFields }
}

/** 任务临时凭证的唯一写入实现：建凭证、写 env/文件、并入任务声明、记审计。 */
async function createTaskTemporaryCredential(
  ctx: HandlerCtx,
  input: TaskTemporaryCredentialInput,
): Promise<{ credentialId: number; sizeBytes: number; createdAt: number }> {
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const box = ctx.deps.secretBox
  const auditActor = await requireAuditActor(ctx)
  const creatorUserId = actor.userId
  const time = stamp()
  validateEnvText(input.envText)
  const writes = fileWrites(input.files) ?? []
  const sizeBytes = writes.reduce((total, file) => total + file.sizeBytes, 0)
  let credentialId: number
  try {
    credentialId = await orm.transaction(async (tx) => {
      const task = await assertTaskAccess(tx, actor, input.taskId)
      if (task.status !== 'open') throw new RpcError('ObjectInUse', '临时凭证需要打开的任务')
      const [created] = await tx
        .insert(credentials)
        .values({
          name: input.displayName,
          description: '',
          instructions: input.instructions,
          envText: box.seal(SECRET_AAD.credentialsEnvText, input.envText),
          ownerUserId: null,
          teamId: null,
          taskId: input.taskId,
          autoMaterialize: false,
          createdByUserId: creatorUserId,
          createdAt: time,
          updatedAt: time,
        })
        .returning({ id: credentials.id })
      if (!created) throw new Error('Credential insert returned no row')
      if (writes.length > 0) await replaceFiles(tx, created.id, writes, time, box)
      const [locked] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for('update')
      if (!locked) objectNotFound('task', input.taskId)
      await tx
        .update(tasks)
        .set({
          credentialIds: mergeCredentialIds(locked.credentialIds, [created.id]),
          updatedAt: time,
        })
        .where(eq(tasks.id, input.taskId))
      await recordAudit(tx, {
        action: input.audit.action,
        targetType: 'credential',
        targetId: created.id,
        targetName: input.displayName,
        actor: auditActor,
        after: input.audit.after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created.id
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  return { credentialId, sizeBytes, createdAt: time }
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
  const created = await createTaskTemporaryCredential(ctx, {
    taskId: p.taskId,
    displayName,
    instructions: TEMPORARY_CREDENTIAL_INSTRUCTIONS,
    envText: '',
    files: [{ name: fileName, content: p.content, contentEncoding: p.contentEncoding }],
    audit: {
      action: 'credential/createTemporary',
      after: { name: displayName, taskId: p.taskId, sizeBytes },
    },
  })
  return {
    credentialId: created.credentialId,
    name: displayName,
    sizeBytes,
    createdAt: created.createdAt,
  }
}

const MODEL_CONFIG_FILE_NAME = 'model-config.json'

function envLine(key: string, value: string, label: string): string {
  if (/[\r\n]/.test(value))
    throw new RpcError('InvalidParams', label + '包含换行，无法生成临时凭证')
  return key + '=' + value
}

/**
 * 把本人模型配置生成为任务临时凭证（快照）：env 放 Key/地址，model-config.json 放模型清单。
 * 仅用户或特权执行者调用；普通 Agent 通过任务凭证链路取用。
 */
export const credentialCreateTemporaryFromModelProvider: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: IdSchema, modelProviderId: IdSchema }), raw)
  if (ctx.agentPrincipal && p.taskId !== ctx.agentPrincipal.taskId)
    throw new RpcError('PermissionDenied', '只能为当前任务创建临时凭证')
  const orm = sql(ctx)
  const actor = await requireActor(ctx)
  const [provider] = await orm
    .select()
    .from(modelProviders)
    .where(and(eq(modelProviders.id, p.modelProviderId), isNull(modelProviders.deletedAt)))
    .limit(1)
  if (!provider) objectNotFound('modelProvider', p.modelProviderId)
  if (Number(provider.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', '你没有访问该模型的权限')
  const apiKey = ctx.deps.secretBox.open(SECRET_AAD.modelProvidersApiKey, provider.apiKey)
  if (apiKey.trim().length === 0) throw new RpcError('InvalidParams', '该模型配置没有 API Key')
  const envLines: string[] = []
  const envKeys: string[] = []
  if (provider.anthropicUrl) {
    envLines.push(envLine('ANTHROPIC_AUTH_TOKEN', apiKey, 'API Key'))
    envLines.push(envLine('ANTHROPIC_BASE_URL', provider.anthropicUrl, 'Anthropic 地址'))
    envKeys.push('ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL')
  }
  if (provider.openaiUrl) {
    envLines.push(envLine('OPENAI_API_KEY', apiKey, 'API Key'))
    envLines.push(envLine('OPENAI_BASE_URL', provider.openaiUrl, 'OpenAI 地址'))
    envKeys.push('OPENAI_API_KEY', 'OPENAI_BASE_URL')
  }
  if (provider.geminiUrl) {
    envLines.push(envLine('GEMINI_API_KEY', apiKey, 'API Key'))
    envLines.push(envLine('GOOGLE_GEMINI_BASE_URL', provider.geminiUrl, 'Gemini 地址'))
    envKeys.push('GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL')
  }
  if (envLines.length === 0) throw new RpcError('InvalidParams', '该模型配置没有可用地址')
  // 展示名保留模型配置的原始名称（含括号等标点）；只去掉控制字符，避免行内引用被换行打断。
  const providerName = String(provider.name)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '')
    .trim()
  const displayName = [...('模型配置 · ' + (providerName || '模型配置'))].slice(0, 255).join('')
  const config = {
    providerId: Number(provider.id),
    name: String(provider.name),
    anthropicUrl: provider.anthropicUrl,
    openaiUrl: provider.openaiUrl,
    geminiUrl: provider.geminiUrl,
    isSupportResponsesApi: provider.isSupportResponsesApi === true,
    modelApis: providerModelApis(provider),
    models: (provider.models ?? []).map((model) => model.id),
    envKeys,
  }
  const created = await createTaskTemporaryCredential(ctx, {
    taskId: p.taskId,
    displayName,
    instructions:
      '来自模型配置「' +
      String(provider.name) +
      '」的临时凭证，仅在本任务内使用，任务关闭后自动删除。API Key 在 env 文件，模型地址与模型清单见 ' +
      MODEL_CONFIG_FILE_NAME +
      '。模型配置更新后，请重新引用。',
    envText: envLines.join('\n'),
    files: [
      {
        name: MODEL_CONFIG_FILE_NAME,
        content: JSON.stringify(config, null, 2),
        contentEncoding: 'utf8',
      },
    ],
    audit: {
      action: 'credential/createTemporaryFromModelProvider',
      after: {
        name: displayName,
        taskId: p.taskId,
        modelProviderId: Number(provider.id),
        providerName: String(provider.name),
      },
    },
  })
  return {
    credentialId: created.credentialId,
    name: displayName,
    sizeBytes: created.sizeBytes,
    createdAt: created.createdAt,
  }
}

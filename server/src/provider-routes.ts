import { and, asc, sql as dbSql, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import {
  type AuditFields,
  putChanged,
  recordAudit,
  recordAuditStandalone,
  resolveAuditActor,
} from './audit.js'
import {
  IdSchema,
  NameSchema,
  objectNotFound as nf,
  parse,
  type Register,
  sql,
  stamp,
} from './business-shared.js'
import { modelProviders, users } from './db/schema.js'
import { providerModelApis } from './model-config.js'
import { mapPostgresError } from './postgres-errors.js'
import { type RepoReadActor, requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

const UrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => ['http:', 'https:'].includes(new URL(value).protocol))

const NullableUrlSchema = z.union([UrlSchema, z.literal('').transform(() => null), z.null()])

const ModelsSchema = z
  .array(z.object({ id: z.string().trim().min(1) }).strict())
  .min(1)
  .transform((models) =>
    models.filter((model, index) => models.findIndex((m) => m.id === model.id) === index),
  )

const ProviderFieldsBaseSchema = z.object({
  name: NameSchema,
  apiKey: z.string().trim().min(1),
  anthropicUrl: NullableUrlSchema.optional(),
  openaiUrl: NullableUrlSchema.optional(),
  isSupportResponsesApi: z.boolean().optional(),
  /** 该 Provider 是否经本机模型网关；默认 false。 */
  localGatewayEnabled: z.boolean().optional(),
  models: ModelsSchema,
  order: z.number().int().nullable().optional(),
})

const ProviderFieldsSchema = ProviderFieldsBaseSchema.superRefine((value, ctx) => {
  if (!value.anthropicUrl && !value.openaiUrl)
    ctx.addIssue({
      code: 'custom',
      path: ['anthropicUrl'],
      message: 'At least one URL is required',
    })
  if (value.isSupportResponsesApi && !value.openaiUrl)
    ctx.addIssue({
      code: 'custom',
      path: ['isSupportResponsesApi'],
      message: 'OpenAI URL is required for Responses API',
    })
})

type ProviderWithOwner = typeof modelProviders.$inferSelect & { ownerName: string | null }

function assertProviderAllowed(
  provider: ProviderWithOwner,
  actor: RepoReadActor,
  message: string,
): void {
  if (!actor.isSuperAdmin && Number(provider.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', message)
}

function listRow(provider: ProviderWithOwner) {
  return {
    id: provider.id,
    name: provider.name,
    ownerUserId: provider.ownerUserId,
    ownerName: provider.ownerName,
    modelApis: providerModelApis(provider),
    localGatewayEnabled: provider.localGatewayEnabled,
    models: provider.models,
    order: provider.order,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  }
}

function detailRow(provider: ProviderWithOwner, box: SecretBox) {
  return {
    ...listRow(provider),
    anthropicUrl: provider.anthropicUrl,
    openaiUrl: provider.openaiUrl,
    isSupportResponsesApi: provider.isSupportResponsesApi,
    localGatewayEnabled: provider.localGatewayEnabled,
    hasApiKey: box.open(SECRET_AAD.modelProvidersApiKey, provider.apiKey).length > 0,
  }
}

async function providerDetail(db: ReturnType<typeof sql>, id: number): Promise<ProviderWithOwner> {
  const [row] = await db
    .select({ provider: modelProviders, ownerName: users.displayName })
    .from(modelProviders)
    .leftJoin(users, eq(users.id, modelProviders.ownerUserId))
    .where(and(eq(modelProviders.id, id), isNull(modelProviders.deletedAt)))
    .limit(1)
  if (!row) nf('modelProvider', id)
  return { ...row.provider, ownerName: row.ownerName }
}

const providerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(ProviderFieldsSchema, raw)
  const actor = await requireRepoReadActor(ctx)
  const auditActor = (await resolveAuditActor(ctx)) ?? { type: 'anonymous' }
  const box = ctx.deps.secretBox
  const time = stamp()
  try {
    const created = await sql(ctx).transaction(async (tx) => {
      const [row] = await tx
        .insert(modelProviders)
        .values({
          ownerUserId: actor.userId,
          name: p.name,
          apiKey: box.seal(SECRET_AAD.modelProvidersApiKey, p.apiKey),
          anthropicUrl: p.anthropicUrl ?? null,
          openaiUrl: p.openaiUrl ?? null,
          isSupportResponsesApi: p.isSupportResponsesApi ?? false,
          localGatewayEnabled: p.localGatewayEnabled ?? false,
          models: p.models,
          order: p.order ?? null,
          createdAt: time,
          updatedAt: time,
        })
        .returning()
      if (!row) throw new Error('Provider insert returned no row')
      await recordAudit(tx, {
        action: 'modelProvider/create',
        targetType: 'modelProvider',
        targetId: row.id,
        targetName: row.name,
        actor: auditActor,
        after: {
          name: row.name,
          ownerUserId: row.ownerUserId,
          modelIds: (row.models ?? []).map((m) => m.id),
          anthropicUrl: row.anthropicUrl,
          openaiUrl: row.openaiUrl,
          isSupportResponsesApi: row.isSupportResponsesApi,
          localGatewayEnabled: row.localGatewayEnabled,
          order: row.order,
        },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    return detailRow(await providerDetail(sql(ctx), created.id), box)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const providerList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const actor = await requireRepoReadActor(ctx)
  const rows = await sql(ctx)
    .select({ provider: modelProviders, ownerName: users.displayName })
    .from(modelProviders)
    .leftJoin(users, eq(users.id, modelProviders.ownerUserId))
    .where(
      actor.isSuperAdmin
        ? isNull(modelProviders.deletedAt)
        : and(isNull(modelProviders.deletedAt), eq(modelProviders.ownerUserId, actor.userId)),
    )
    .orderBy(
      isNull(modelProviders.order),
      asc(modelProviders.order),
      asc(modelProviders.name),
      asc(modelProviders.id),
    )
  return { items: rows.map((row) => listRow({ ...row.provider, ownerName: row.ownerName })) }
}

const providerGet: RpcHandler = async (ctx, raw) => {
  const actor = await requireRepoReadActor(ctx)
  const provider = await providerDetail(sql(ctx), parse(z.object({ id: IdSchema }), raw).id)
  assertProviderAllowed(provider, actor, '你没有访问该模型的权限')
  return detailRow(provider, ctx.deps.secretBox)
}

/** 唯一明文出口：返回库存 apiKey；权限与 get 一致。 */
const providerReveal: RpcHandler = async (ctx, raw) => {
  const actor = await requireRepoReadActor(ctx)
  const auditActor = (await resolveAuditActor(ctx)) ?? { type: 'anonymous' }
  const provider = await providerDetail(sql(ctx), parse(z.object({ id: IdSchema }), raw).id)
  assertProviderAllowed(provider, actor, '你没有访问该模型的权限')
  const apiKey = ctx.deps.secretBox.open(SECRET_AAD.modelProvidersApiKey, provider.apiKey)
  const payload = {
    id: provider.id,
    apiKey,
    hasApiKey: apiKey.length > 0,
    updatedAt: provider.updatedAt,
  }
  await recordAuditStandalone(sql(ctx), {
    action: 'modelProvider/reveal',
    targetType: 'modelProvider',
    targetId: provider.id,
    targetName: provider.name,
    actor: auditActor,
    after: {},
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return payload
}

const providerUpdate: RpcHandler = async (ctx, raw) => {
  const actor = await requireRepoReadActor(ctx)
  const auditActor = (await resolveAuditActor(ctx)) ?? { type: 'anonymous' }
  const current = await providerDetail(
    sql(ctx),
    parse(z.object({ id: IdSchema }).passthrough(), raw).id,
  )
  assertProviderAllowed(current, actor, '你没有管理该模型的权限')
  const p = parse(
    ProviderFieldsBaseSchema.partial()
      .extend({ id: IdSchema })
      .superRefine((value, ctx) => {
        const anthropicUrl =
          value.anthropicUrl === undefined ? current.anthropicUrl : value.anthropicUrl
        const openaiUrl = value.openaiUrl === undefined ? current.openaiUrl : value.openaiUrl
        const responses = value.isSupportResponsesApi ?? current.isSupportResponsesApi
        if (!anthropicUrl && !openaiUrl)
          ctx.addIssue({
            code: 'custom',
            path: ['anthropicUrl'],
            message: 'At least one URL is required',
          })
        if (responses && !openaiUrl)
          ctx.addIssue({
            code: 'custom',
            path: ['isSupportResponsesApi'],
            message: 'OpenAI URL is required for Responses API',
          })
      }),
    raw,
  )
  const db = sql(ctx)
  const box = ctx.deps.secretBox
  if (
    p.name === undefined &&
    p.apiKey === undefined &&
    p.anthropicUrl === undefined &&
    p.openaiUrl === undefined &&
    p.isSupportResponsesApi === undefined &&
    p.localGatewayEnabled === undefined &&
    p.models === undefined &&
    p.order === undefined
  )
    throw new RpcError('InvalidParams', 'Empty request body')
  const sealedApiKey =
    p.apiKey !== undefined &&
    box.contentChanged(SECRET_AAD.modelProvidersApiKey, current.apiKey, p.apiKey)
      ? box.seal(SECRET_AAD.modelProvidersApiKey, p.apiKey)
      : undefined
  try {
    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(modelProviders)
        .set({
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(sealedApiKey === undefined ? {} : { apiKey: sealedApiKey }),
          ...(p.anthropicUrl !== undefined ? { anthropicUrl: p.anthropicUrl } : {}),
          ...(p.openaiUrl !== undefined ? { openaiUrl: p.openaiUrl } : {}),
          ...(p.isSupportResponsesApi !== undefined
            ? { isSupportResponsesApi: p.isSupportResponsesApi }
            : {}),
          ...(p.localGatewayEnabled !== undefined
            ? { localGatewayEnabled: p.localGatewayEnabled }
            : {}),
          ...(p.models !== undefined ? { models: p.models } : {}),
          ...(p.order !== undefined ? { order: p.order } : {}),
          updatedAt: stamp(),
        })
        .where(and(eq(modelProviders.id, p.id), isNull(modelProviders.deletedAt)))
        .returning()
      if (!row) return null
      const before: AuditFields = {}
      const after: AuditFields = {}
      putChanged(before, after, 'name', current.name, p.name)
      putChanged(before, after, 'anthropicUrl', current.anthropicUrl, p.anthropicUrl)
      putChanged(before, after, 'openaiUrl', current.openaiUrl, p.openaiUrl)
      putChanged(
        before,
        after,
        'isSupportResponsesApi',
        current.isSupportResponsesApi,
        p.isSupportResponsesApi,
      )
      putChanged(
        before,
        after,
        'localGatewayEnabled',
        current.localGatewayEnabled,
        p.localGatewayEnabled,
      )
      putChanged(before, after, 'order', current.order, p.order)
      if (p.models !== undefined) {
        const prev = (current.models ?? []).map((m) => m.id)
        const next = p.models.map((m) => m.id)
        if (JSON.stringify(prev) !== JSON.stringify(next)) {
          before.modelIds = prev
          after.modelIds = next
        }
      }
      if (sealedApiKey !== undefined) after.apiKeyChanged = true
      await recordAudit(tx, {
        action: 'modelProvider/update',
        targetType: 'modelProvider',
        targetId: p.id,
        targetName: p.name ?? current.name,
        actor: auditActor,
        before,
        after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    return updated
      ? detailRow({ ...updated, ownerName: current.ownerName }, box)
      : nf('modelProvider', p.id)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const providerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireRepoReadActor(ctx)
  const auditActor = (await resolveAuditActor(ctx)) ?? { type: 'anonymous' }
  const current = await providerDetail(sql(ctx), p.id)
  assertProviderAllowed(current, actor, '你没有管理该模型的权限')
  const db = sql(ctx)
  const time = stamp()
  const deleted = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(modelProviders)
      .set({
        name: dbSql`${modelProviders.name} || ' #' || ${modelProviders.id}::text`,
        apiKey: '',
        deletedAt: time,
        updatedAt: time,
      })
      .where(and(eq(modelProviders.id, p.id), isNull(modelProviders.deletedAt)))
      .returning({ id: modelProviders.id })
    if (!row) return false
    await recordAudit(tx, {
      action: 'modelProvider/delete',
      targetType: 'modelProvider',
      targetId: p.id,
      targetName: String(current.name),
      actor: auditActor,
      before: { name: String(current.name), ownerUserId: Number(current.ownerUserId) },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return true
  })
  if (!deleted) nf('modelProvider', p.id)
  return { deleted: true }
}

export function registerProviderRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'modelProvider/create': providerCreate,
    'modelProvider/list': providerList,
    'modelProvider/get': providerGet,
    'modelProvider/reveal': providerReveal,
    'modelProvider/update': providerUpdate,
    'modelProvider/delete': providerDelete,
  }))
    register(method, handler)
}

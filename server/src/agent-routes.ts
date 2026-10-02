import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
import { type AuditFields, type AuditScalar, recordAudit, requireAuditActor } from './audit.js'
import {
  assertComputer,
  sql as db,
  IdSchema,
  NameSchema,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
} from './business-shared.js'
import { agents, computers, modelProviders, users } from './db/schema.js'
import { type ModelApi, ModelApiSchema, providerModelApis } from './model-config.js'
import { mapPostgresError } from './postgres-errors.js'
import {
  assertAgentControl,
  assertComputerControl,
  requireResourceActor,
} from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { AGENT_RUNTIME_TYPES } from './schemas/runtime-types.js'

const NullableIdSchema = IdSchema.nullable()
const NullableStringSchema = z.string().nullable()

/** 工具呈现模式目前只由 DeepSeek Harness 实现；其余 runtime 不接受该字段。 */
const ToolsModeSchema = z.enum(['native', 'ptc'])
const TOOLS_MODE_RUNTIME_TYPE = 'deepseekharness'

/** agent/update 审计白名单与顺序（提案 §3.4.1）。 */
const AGENT_UPDATE_AUDIT_FIELDS = [
  'name',
  'description',
  'providerId',
  'builtinModel',
  'modelId',
  'modelApi',
  'reasoningEffort',
  'toolsMode',
  'order',
] as const

function assertToolsModeRuntime(runtimeType: string, toolsMode: string | null | undefined): void {
  if (toolsMode !== null && toolsMode !== undefined && runtimeType !== TOOLS_MODE_RUNTIME_TYPE)
    throw new RpcError('InvalidParams', 'Tools mode is only supported for DeepSeek Harness')
}

interface ModelSelection {
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: ModelApi | null
  reasoningEffort: string | null
}

async function validateModelSelection(
  ctx: Parameters<RpcHandler>[0],
  selection: ModelSelection,
  computerOwnerUserId: number,
): Promise<void> {
  if (selection.providerId === null) {
    if (selection.modelId !== null || selection.modelApi !== null)
      throw new RpcError('InvalidParams', 'Provider model fields require a Provider')
    return
  }

  if (selection.builtinModel !== '')
    throw new RpcError('InvalidParams', 'Built-in model must be empty for a Provider model')
  if (!selection.modelApi)
    throw new RpcError('InvalidParams', 'Model API is required for a Provider model')
  const [provider] = await db(ctx)
    .select()
    .from(modelProviders)
    .where(and(eq(modelProviders.id, selection.providerId), isNull(modelProviders.deletedAt)))
    .limit(1)
  if (!provider) objectNotFound('modelProvider', selection.providerId)
  if (Number(provider.ownerUserId) !== computerOwnerUserId)
    throw new RpcError('InvalidParams', 'Provider does not belong to the Computer owner')
  if (!providerModelApis(provider).includes(selection.modelApi))
    throw new RpcError('InvalidParams', 'Provider does not support the selected model API')
  if (!selection.modelId)
    throw new RpcError('InvalidParams', 'Model ID is required for a Provider model')
  if (!provider.models.some((model) => model.id === selection.modelId))
    throw new RpcError('InvalidParams', 'Model ID is not configured on the Provider')
}

async function ordinaryAgent(orm: ReturnType<typeof db>, id: number) {
  const [row] = await orm
    .select()
    .from(agents)
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
    .limit(1)
  return row
}

async function createAgent(ctx: Parameters<RpcHandler>[0], raw: unknown) {
  const p = parse(
    z.object({
      name: NameSchema,
      computerId: IdSchema,
      description: z.string().optional(),
      providerId: NullableIdSchema.optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES),
      builtinModel: z.string().optional(),
      modelId: NullableStringSchema.optional(),
      modelApi: ModelApiSchema.nullable().optional(),
      reasoningEffort: NullableStringSchema.optional(),
      toolsMode: ToolsModeSchema.nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  assertToolsModeRuntime(p.runtimeType, p.toolsMode)
  const orm = db(ctx)
  const time = now()
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  try {
    return await orm.transaction(async (tx) => {
      // 目标 Computer 必须存在且未软删，且为 owner/超管（软删=删除 -> 404）
      const computer = await assertComputerControl(tx, actor, p.computerId)
      const computerOwnerUserId = Number(computer.ownerUserId)
      const selection: ModelSelection = {
        providerId: p.providerId ?? null,
        builtinModel: p.providerId ? '' : (p.builtinModel ?? ''),
        modelId: p.providerId ? (p.modelId ?? null) : null,
        modelApi: p.providerId ? (p.modelApi ?? null) : null,
        reasoningEffort: p.reasoningEffort ?? null,
      }
      await validateModelSelection(ctx, selection, computerOwnerUserId)
      const [created] = await tx
        .insert(agents)
        .values({
          computerId: p.computerId,
          name: p.name,
          description: p.description ?? '',
          providerId: selection.providerId,
          runtimeType: p.runtimeType,
          builtinModel: selection.builtinModel,
          modelId: selection.modelId,
          modelApi: selection.modelApi,
          reasoningEffort: selection.reasoningEffort,
          toolsMode: p.toolsMode ?? null,
          order: p.order ?? null,
          createdAt: time,
          updatedAt: time,
        })
        .returning()
      if (!created) throw new Error('Agent insert returned no row')
      await recordAudit(tx, {
        action: 'agent/create',
        targetType: 'agent',
        targetId: created.id,
        targetName: created.name,
        actor: auditActor,
        after: {
          name: created.name,
          computerId: created.computerId,
          runtimeType: created.runtimeType,
          providerId: created.providerId,
          modelId: created.modelId,
          toolsMode: created.toolsMode,
        },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const agentCreate: RpcHandler = (ctx, raw) => createAgent(ctx, raw)

const agentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({ view: z.literal('overview').optional(), availableOnly: z.boolean().optional() })
      .strict(),
    raw,
  )
  // owner 非 active 的 Computer/Agent principal 一律拒绝（与全拒绝口径一致）。
  const actor = await requireResourceActor(ctx)
  const orm = db(ctx)
  const orderBy = [isNull(agents.order), asc(agents.order), asc(agents.name), asc(agents.id)]
  if (p.view !== 'overview') {
    const rows = await orm
      .select({ agent: agents, ownerStatus: users.status })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .leftJoin(users, eq(users.id, computers.ownerUserId))
      .where(
        and(
          isNull(agents.deletedAt),
          p.availableOnly ? eq(users.status, 'active') : undefined,
          p.availableOnly ? isNull(computers.deletedAt) : undefined,
        ),
      )
      .orderBy(...orderBy)
    return {
      items: rows.map((row) => ({
        ...row.agent,
        ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
      })),
    }
  }
  // 列表页专用投影：一次算好电脑/负责人/模型展示信息，不查设备、不查 session。
  const rows = await orm
    .select({
      agent: agents,
      computerName: computers.name,
      ownerUserId: computers.ownerUserId,
      ownerStatus: users.status,
      ownerDisplayName: users.displayName,
      providerName: modelProviders.name,
    })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .leftJoin(modelProviders, eq(modelProviders.id, agents.providerId))
    .where(
      and(
        isNull(agents.deletedAt),
        p.availableOnly ? eq(users.status, 'active') : undefined,
        p.availableOnly ? isNull(computers.deletedAt) : undefined,
      ),
    )
    .orderBy(...orderBy)
  return {
    items: rows.map((row) => ({
      ...row.agent,
      computerName: row.computerName,
      ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
      ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
      ownerDisplayName: row.ownerDisplayName ?? null,
      modelProviderName: row.agent.providerId === null ? null : row.providerName,
      modelKind: row.agent.providerId === null ? ('builtin' as const) : ('provider' as const),
      modelName:
        row.agent.providerId === null
          ? row.agent.builtinModel || null
          : (row.agent.modelId ?? null),
      canManage:
        actor.isSuperAdmin ||
        (row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId),
    })),
  }
}

const agentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await requireResourceActor(ctx)
  const row = await ordinaryAgent(db(ctx), p.id)
  if (!row) objectNotFound('agent', p.id)
  return row
}

const agentUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      computerId: IdSchema.optional(),
      runtimeType: z.enum(AGENT_RUNTIME_TYPES).optional(),
      name: NameSchema.optional(),
      description: z.string().optional(),
      providerId: NullableIdSchema.optional(),
      builtinModel: z.string().optional(),
      modelId: NullableStringSchema.optional(),
      modelApi: ModelApiSchema.nullable().optional(),
      reasoningEffort: NullableStringSchema.optional(),
      toolsMode: ToolsModeSchema.nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  if (p.computerId !== undefined || p.runtimeType !== undefined)
    throw new RpcError('ImmutableField', 'Agent identity is immutable', {
      fields: ['computerId', 'runtimeType'],
    })
  const orm = db(ctx)
  const current = await ordinaryAgent(orm, p.id)
  if (!current) objectNotFound('agent', p.id)
  await assertAgentControl(orm, await requireResourceActor(ctx), p.id)
  const auditActor = await requireAuditActor(ctx)
  assertToolsModeRuntime(current.runtimeType, p.toolsMode)
  let modelSelection: ModelSelection | undefined
  if (
    p.name === undefined &&
    p.description === undefined &&
    p.providerId === undefined &&
    p.builtinModel === undefined &&
    p.modelId === undefined &&
    p.modelApi === undefined &&
    p.reasoningEffort === undefined &&
    p.toolsMode === undefined &&
    p.order === undefined
  )
    throw new RpcError('InvalidParams', 'Empty request body')
  if (
    p.providerId !== undefined ||
    p.builtinModel !== undefined ||
    p.modelId !== undefined ||
    p.modelApi !== undefined ||
    p.reasoningEffort !== undefined
  ) {
    const providerId = p.providerId === undefined ? current.providerId : p.providerId
    const currentModelApi =
      current.modelApi === null ? null : ModelApiSchema.parse(current.modelApi)
    modelSelection = {
      providerId,
      builtinModel: providerId === null ? (p.builtinModel ?? current.builtinModel) : '',
      modelId: providerId === null ? null : p.modelId === undefined ? current.modelId : p.modelId,
      modelApi:
        providerId === null ? null : p.modelApi === undefined ? currentModelApi : p.modelApi,
      reasoningEffort:
        p.reasoningEffort === undefined ? current.reasoningEffort : p.reasoningEffort,
    }
    const computer = await assertComputer(orm, current.computerId)
    await validateModelSelection(ctx, modelSelection, Number(computer.ownerUserId))
  }
  try {
    return await orm.transaction(async (tx) => {
      const [updated] = await tx
        .update(agents)
        .set({
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.description !== undefined ? { description: p.description } : {}),
          ...(modelSelection
            ? {
                providerId: modelSelection.providerId,
                builtinModel: modelSelection.builtinModel,
                modelId: modelSelection.modelId,
                modelApi: modelSelection.modelApi,
                reasoningEffort: modelSelection.reasoningEffort,
              }
            : {}),
          ...(p.toolsMode !== undefined ? { toolsMode: p.toolsMode } : {}),
          ...(p.order !== undefined ? { order: p.order } : {}),
          updatedAt: now(),
        })
        .where(eq(agents.id, p.id))
        .returning()
      if (!updated) objectNotFound('agent', p.id)
      // 只记真正变化的字段；值全未变则不写审计行（与 S2 setSuperAdmin 对齐）。
      const before: AuditFields = {}
      const after: AuditFields = {}
      for (const field of AGENT_UPDATE_AUDIT_FIELDS) {
        const previous = current[field]
        const next = updated[field]
        if (previous !== next) {
          before[field] = previous as AuditScalar
          after[field] = next as AuditScalar
        }
      }
      if (Object.keys(after).length > 0)
        await recordAudit(tx, {
          action: 'agent/update',
          targetType: 'agent',
          targetId: p.id,
          targetName: updated.name,
          actor: auditActor,
          before,
          after,
          sourceIp: ctx.sourceIp ?? null,
          requestId: ctx.requestId,
        })
      return updated
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const agentDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  const result = await ctx.deps.committedChanges.transaction(db(ctx), async (tx, changes) => {
    const agent = await assertAgentControl(tx, actor, p.id)
    const deleted = await softDeleteAgents(tx, [p.id], now(), changes)
    if (deleted.agentIds.length === 0) objectNotFound('agent', p.id)
    await recordAudit(tx, {
      action: 'agent/delete',
      targetType: 'agent',
      targetId: p.id,
      targetName: agent.name,
      actor: auditActor,
      before: { name: agent.name, computerId: agent.computerId },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return deleted
  })
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return { deleted: true }
}

export function registerAgentRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'agent/create': agentCreate,
    'agent/list': agentList,
    'agent/get': agentGet,
    'agent/update': agentUpdate,
    'agent/delete': agentDelete,
  }))
    register(method, handler)
}

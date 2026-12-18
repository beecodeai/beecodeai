import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
import { assertOrdinaryAgentMayUseModelSelection } from './agent-model-guard.js'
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
import type { ServerDbHandle } from './db/database.js'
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

/** 工具呈现模式按 runtime 白名单校验；未列出的 runtime 不接受该字段。 */
const ToolsModeSchema = z.enum(['native', 'ptc', 'codemode'])
type ToolsMode = z.infer<typeof ToolsModeSchema>
const TOOLS_MODES_BY_RUNTIME: Partial<Record<string, readonly ToolsMode[]>> = {
  deepseekharness: ['native', 'ptc'],
  pi: ['native', 'codemode'],
}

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
  'contextCompactionPercent',
  'order',
] as const

function assertToolsModeRuntime(
  runtimeType: string,
  toolsMode: ToolsMode | null | undefined,
): void {
  if (toolsMode === null || toolsMode === undefined) return
  const allowed = TOOLS_MODES_BY_RUNTIME[runtimeType]
  if (!allowed?.includes(toolsMode))
    throw new RpcError('InvalidParams', '当前编程引擎不支持该工具模式')
}

interface ModelSelection {
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: ModelApi | null
  reasoningEffort: string | null
}

/** Antigravity 内置模式：空串/纯空白归一为默认 null；其他值保留。 */
function normalizeAntigravityReasoningEffort(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value
}

async function validateModelSelection(
  orm: ServerDbHandle,
  selection: ModelSelection,
  computerOwnerUserId: number,
  runtimeType: string,
): Promise<void> {
  if (selection.providerId === null) {
    // Builtin concrete model is supported by CodeBuddy and Google Antigravity;
    // every other engine only has the default entry.
    const supportsConcreteBuiltinModel =
      runtimeType === 'codebuddy' || runtimeType === 'antigravity'
    if (!supportsConcreteBuiltinModel && selection.builtinModel !== '')
      throw new RpcError('InvalidParams', '该编程引擎只支持默认模型')
    if (selection.modelId !== null || selection.modelApi !== null)
      throw new RpcError('InvalidParams', '填写模型字段时必须选择模型')
    return
  }

  if (selection.builtinModel !== '')
    throw new RpcError('InvalidParams', '使用模型时不能同时填写内置模型')
  if (!selection.modelApi) throw new RpcError('InvalidParams', '使用模型时必须填写模型 API')
  const [provider] = await orm
    .select()
    .from(modelProviders)
    .where(and(eq(modelProviders.id, selection.providerId), isNull(modelProviders.deletedAt)))
    .limit(1)
  if (!provider) objectNotFound('modelProvider', selection.providerId)
  if (Number(provider.ownerUserId) !== computerOwnerUserId)
    throw new RpcError('InvalidParams', '模型不属于该电脑的所有者')
  if (!providerModelApis(provider).includes(selection.modelApi))
    throw new RpcError('InvalidParams', '该模型不支持所选的模型 API')
  if (!selection.modelId) throw new RpcError('InvalidParams', '使用模型时必须填写模型 ID')
  if (!provider.models.some((model) => model.id === selection.modelId))
    throw new RpcError('InvalidParams', '该模型未配置此模型 ID')
}

async function ordinaryAgent(orm: ReturnType<typeof db>, id: number) {
  const [row] = await orm
    .select({ agent: agents })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(and(eq(agents.id, id), isNull(agents.deletedAt), isNull(computers.deletedAt)))
    .limit(1)
  return row?.agent
}

/** agent/* 响应的显式投影：只暴露客户端契约字段，不随 DB 加列漂移。 */
function agentResponse(row: typeof agents.$inferSelect) {
  return {
    id: Number(row.id),
    computerId: Number(row.computerId),
    name: row.name,
    description: row.description,
    providerId: row.providerId === null ? null : Number(row.providerId),
    runtimeType: row.runtimeType,
    builtinModel: row.builtinModel,
    modelId: row.modelId,
    modelApi: row.modelApi,
    reasoningEffort: row.reasoningEffort,
    toolsMode: row.toolsMode,
    contextCompactionPercent: row.contextCompactionPercent,
    order: row.order,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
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
      contextCompactionPercent: z.number().int().min(30).max(90).nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  assertToolsModeRuntime(p.runtimeType, p.toolsMode)
  const orm = db(ctx)
  const time = now()
  const actor = await requireResourceActor(ctx)
  const providerId = p.providerId ?? null
  const builtinModel = providerId === null ? (p.builtinModel ?? '') : ''
  const isAntigravityBuiltin = providerId === null && p.runtimeType === 'antigravity'
  const selection: ModelSelection = {
    providerId,
    builtinModel,
    modelId: providerId !== null ? (p.modelId ?? null) : null,
    modelApi: providerId !== null ? (p.modelApi ?? null) : null,
    reasoningEffort:
      providerId !== null
        ? (p.reasoningEffort ?? null)
        : isAntigravityBuiltin && builtinModel !== ''
          ? normalizeAntigravityReasoningEffort(p.reasoningEffort)
          : null,
  }
  const ownAgent = ctx.agentPrincipal
    ? await ordinaryAgent(orm, ctx.agentPrincipal.agentId)
    : undefined
  assertOrdinaryAgentMayUseModelSelection(ctx, actor, selection, ownAgent)
  const auditActor = await requireAuditActor(ctx)
  try {
    return await orm.transaction(async (tx) => {
      // 目标 Computer 必须存在且未软删，且为 owner/超管（软删=删除 -> 404）
      const computer = await assertComputerControl(tx, actor, p.computerId)
      const computerOwnerUserId = Number(computer.ownerUserId)
      await validateModelSelection(tx, selection, computerOwnerUserId, p.runtimeType)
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
          // 内置默认模型 / 非 Antigravity 内置模式归属为 null；Antigravity 具体模型保留用户选择。
          reasoningEffort: selection.reasoningEffort,
          toolsMode: p.toolsMode ?? null,
          contextCompactionPercent: p.contextCompactionPercent ?? null,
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
          contextCompactionPercent: created.contextCompactionPercent,
        },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return agentResponse(created)
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const agentCreate: RpcHandler = (ctx, raw) => createAgent(ctx, raw)

/**
 * Agent 的模型展示信息。Provider 名与模型名不是密钥，可对所有人展示；
 * 解析收拢在服务端一处，前端不再依赖「自己可见的 Provider」列表。
 */
function modelDisplayFields(
  agent: { providerId: number | null; builtinModel: string | null; modelId: string | null },
  providerName: string | null,
) {
  return {
    modelProviderName: agent.providerId === null ? null : providerName,
    modelKind: agent.providerId === null ? ('builtin' as const) : ('provider' as const),
    modelName: agent.providerId === null ? agent.builtinModel || null : (agent.modelId ?? null),
  }
}

const agentList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ view: z.literal('overview').optional(), availableOnly: z.boolean().optional() }),
    raw,
  )
  // owner 非 active 的 Computer/Agent principal 一律拒绝（与全拒绝口径一致）。
  await requireResourceActor(ctx)
  const orm = db(ctx)
  const orderBy = [isNull(agents.order), asc(agents.order), asc(agents.name), asc(agents.id)]
  if (p.view !== 'overview') {
    const rows = await orm
      .select({ agent: agents, ownerStatus: users.status, providerName: modelProviders.name })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .leftJoin(users, eq(users.id, computers.ownerUserId))
      .leftJoin(
        modelProviders,
        and(eq(modelProviders.id, agents.providerId), isNull(modelProviders.deletedAt)),
      )
      .where(
        and(
          isNull(agents.deletedAt),
          isNull(computers.deletedAt),
          p.availableOnly ? eq(users.status, 'active') : undefined,
        ),
      )
      .orderBy(...orderBy)
    return {
      items: rows.map((row) => ({
        ...agentResponse(row.agent),
        ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
        ...modelDisplayFields(row.agent, row.providerName),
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
    .leftJoin(
      modelProviders,
      and(eq(modelProviders.id, agents.providerId), isNull(modelProviders.deletedAt)),
    )
    .where(
      and(
        isNull(agents.deletedAt),
        isNull(computers.deletedAt),
        p.availableOnly ? eq(users.status, 'active') : undefined,
      ),
    )
    .orderBy(...orderBy)
  return {
    items: rows.map((row) => ({
      ...agentResponse(row.agent),
      computerName: row.computerName,
      ownerUserId: row.ownerUserId === null ? null : Number(row.ownerUserId),
      ownerStatus: row.ownerStatus === 'active' ? ('active' as const) : ('disabled' as const),
      ownerDisplayName: row.ownerDisplayName ?? null,
      ...modelDisplayFields(row.agent, row.providerName),
    })),
  }
}

const agentGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await requireResourceActor(ctx)
  const row = await ordinaryAgent(db(ctx), p.id)
  if (!row) objectNotFound('agent', p.id)
  return agentResponse(row)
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
      contextCompactionPercent: z.number().int().min(30).max(90).nullable().optional(),
      order: z.number().int().nullable().optional(),
    }),
    raw,
  )
  if (p.computerId !== undefined || p.runtimeType !== undefined)
    throw new RpcError('ImmutableField', '智能体身份不可修改', {
      fields: ['computerId', 'runtimeType'],
    })
  const orm = db(ctx)
  const current = await ordinaryAgent(orm, p.id)
  if (!current) objectNotFound('agent', p.id)
  const actor = await requireResourceActor(ctx)
  await assertAgentControl(orm, actor, p.id)
  if (
    ctx.agentPrincipal &&
    actor.privileged !== true &&
    (p.providerId !== undefined ||
      p.builtinModel !== undefined ||
      p.modelId !== undefined ||
      p.modelApi !== undefined ||
      p.reasoningEffort !== undefined)
  )
    throw new RpcError('PermissionDenied', '普通智能体不能修改智能体的模型配置')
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
    p.contextCompactionPercent === undefined &&
    p.order === undefined
  )
    throw new RpcError('InvalidParams', '请求内容为空')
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
    const builtinModel = providerId === null ? (p.builtinModel ?? current.builtinModel) : ''
    const isAntigravityBuiltin = providerId === null && current.runtimeType === 'antigravity'
    let reasoningEffort: string | null
    if (providerId !== null) {
      reasoningEffort =
        p.reasoningEffort === undefined ? current.reasoningEffort : p.reasoningEffort
    } else if (isAntigravityBuiltin) {
      const modelChanged =
        p.builtinModel !== undefined && p.builtinModel !== (current.builtinModel ?? '')
      const rawEffort =
        p.reasoningEffort === undefined
          ? modelChanged
            ? null
            : current.reasoningEffort
          : p.reasoningEffort
      reasoningEffort = builtinModel === '' ? null : normalizeAntigravityReasoningEffort(rawEffort)
    } else {
      reasoningEffort = null
    }
    modelSelection = {
      providerId,
      builtinModel,
      modelId: providerId === null ? null : p.modelId === undefined ? current.modelId : p.modelId,
      modelApi:
        providerId === null ? null : p.modelApi === undefined ? currentModelApi : p.modelApi,
      reasoningEffort,
    }
    const computer = await assertComputer(orm, current.computerId)
    await validateModelSelection(
      orm,
      modelSelection,
      Number(computer.ownerUserId),
      current.runtimeType,
    )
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
          ...(p.contextCompactionPercent !== undefined
            ? { contextCompactionPercent: p.contextCompactionPercent }
            : {}),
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
      return agentResponse(updated)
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

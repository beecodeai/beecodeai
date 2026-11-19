import { and, desc, eq, gte, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  AUDITED_METHODS,
  type AuditScalar,
  listAuditMethodCatalog,
  recordAuditStandalone,
  requireAuditActor,
} from './audit.js'
import { parse, type Register } from './business-shared.js'
import { auditEvents } from './db/schema.js'
import { decodePageCursor, encodePageCursor } from './page-cursor.js'
import { requireRepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'

const AUDIT_LIST_DEFAULT_LIMIT = 50
const AUDIT_LIST_MAX_LIMIT = 200

const auditListParams = z.object({
  actorUserId: z.number().int().positive().optional(),
  actorAgentId: z.number().int().positive().optional(),
  action: z.string().trim().min(1).max(200).optional(),
  targetType: z.string().trim().min(1).max(120).optional(),
  targetId: z.string().trim().min(1).max(200).optional(),
  outcome: z.enum(['success', 'failure']).optional(),
  from: z.number().int().safe().min(0).optional(),
  to: z.number().int().safe().min(0).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(AUDIT_LIST_MAX_LIMIT).optional(),
})

type AuditListInput = z.infer<typeof auditListParams>

/** 过滤条件的 canonical JSON：既绑定 cursor，也作为审计留痕的查询摘要来源。 */
function filterKey(input: AuditListInput): string {
  return JSON.stringify({
    actorUserId: input.actorUserId ?? null,
    actorAgentId: input.actorAgentId ?? null,
    action: input.action ?? null,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    outcome: input.outcome ?? null,
    from: input.from ?? null,
    to: input.to ?? null,
  })
}

function filterConditions(input: AuditListInput) {
  return and(
    input.actorUserId === undefined ? undefined : eq(auditEvents.actorUserId, input.actorUserId),
    input.actorAgentId === undefined ? undefined : eq(auditEvents.actorAgentId, input.actorAgentId),
    input.action === undefined ? undefined : eq(auditEvents.action, input.action),
    input.targetType === undefined ? undefined : eq(auditEvents.targetType, input.targetType),
    input.targetId === undefined ? undefined : eq(auditEvents.targetId, input.targetId),
    input.outcome === undefined ? undefined : eq(auditEvents.outcome, input.outcome),
    input.from === undefined ? undefined : gte(auditEvents.createdAt, input.from),
    input.to === undefined ? undefined : lt(auditEvents.createdAt, input.to),
  )
}

function conditionSummary(input: AuditListInput): Record<string, AuditScalar> {
  const summary: Record<string, AuditScalar> = {}
  if (input.actorUserId !== undefined) summary.actorUserId = input.actorUserId
  if (input.actorAgentId !== undefined) summary.actorAgentId = input.actorAgentId
  if (input.action !== undefined) summary.action = input.action
  if (input.targetType !== undefined) summary.targetType = input.targetType
  if (input.targetId !== undefined) summary.targetId = input.targetId
  if (input.outcome !== undefined) summary.outcome = input.outcome
  if (input.from !== undefined) summary.from = input.from
  if (input.to !== undefined) summary.to = input.to
  return summary
}

/** audit/list 响应的显式投影：只暴露客户端契约字段，不随 DB 加列漂移。 */
function auditEventResponse(row: typeof auditEvents.$inferSelect) {
  return {
    id: Number(row.id),
    createdAt: row.createdAt,
    actorType: row.actorType,
    actorUserId: row.actorUserId === null ? null : Number(row.actorUserId),
    actorAgentId: row.actorAgentId === null ? null : Number(row.actorAgentId),
    actorTaskId: row.actorTaskId === null ? null : Number(row.actorTaskId),
    actorProgramTokenId: row.actorProgramTokenId === null ? null : Number(row.actorProgramTokenId),
    actorName: row.actorName,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    targetName: row.targetName,
    outcome: row.outcome,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    sourceIp: row.sourceIp,
    before: row.before,
    after: row.after,
    requestId: row.requestId,
  }
}

const auditList: RpcHandler = async (ctx, raw) => {
  const input = parse(auditListParams, raw)
  const actor = await requireRepoReadActor(ctx)
  // 审计超管的唯一授权判定：Human 直接判，Agent 取 Computer owner。凭证面在
  // METHOD_POLICY 登记为 human-or-agent（本体系的显式例外），此处是授权真源。
  if (!actor.isSuperAdmin) throw new RpcError('PermissionDenied', '需要超级管理员权限')

  const limit = input.limit ?? AUDIT_LIST_DEFAULT_LIMIT
  const where = filterConditions(input)
  const cursor = decodePageCursor(input.cursor, { kind: 'audit-list', filter: filterKey(input) })
  const keyset =
    cursor === null
      ? undefined
      : or(
          lt(auditEvents.createdAt, cursor.value),
          and(eq(auditEvents.createdAt, cursor.value), lt(auditEvents.id, cursor.id)),
        )
  const rows = await ctx.deps.db.orm
    .select()
    .from(auditEvents)
    .where(and(where, keyset))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit + 1)
  const items = rows.slice(0, limit).map(auditEventResponse)
  const hasMore = rows.length > limit
  const last = items.at(-1)
  const nextCursor =
    hasMore && last
      ? encodePageCursor({
          kind: 'audit-list',
          filter: filterKey(input),
          value: last.createdAt,
          id: last.id,
        })
      : null
  // total 仅无 cursor 首查计算；翻页返回 null（写放大表避免每次 COUNT）。
  let total: number | null = null
  if (input.cursor === undefined) {
    const [counted] = await ctx.deps.db.orm
      .select({ count: sql<number>`count(*)::int` })
      .from(auditEvents)
      .where(where)
    total = counted?.count ?? 0
  }

  // 查询成功后、返回前留痕；写条件单一真源在审计契约，不在 handler 重复判 cursor。
  const contract = AUDITED_METHODS.get('audit/list')
  if (contract?.writeCondition?.(input as unknown as Record<string, unknown>)) {
    const auditActor = await requireAuditActor(ctx)
    await recordAuditStandalone(ctx.deps.db.orm, {
      action: 'audit/list',
      targetType: 'audit',
      targetId: null,
      actor: auditActor,
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
      after: conditionSummary(input),
    })
  }
  return { items, nextCursor, hasMore, total }
}

/** 只读筛选目录：动作/对象类型来自服务端 AUDITED_METHODS 唯一真源。 */
const auditMethods: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const actor = await requireRepoReadActor(ctx)
  // 同 auditList：超管授权单一真源，两条凭证路径共用。
  if (!actor.isSuperAdmin) throw new RpcError('PermissionDenied', '需要超级管理员权限')
  return listAuditMethodCatalog()
}

export function registerAuditRoutes(register: Register): void {
  register('audit/list', auditList)
  register('audit/methods', auditMethods)
}

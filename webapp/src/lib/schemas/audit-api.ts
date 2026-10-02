import { z } from 'zod'

/** 审计结果：success | failure。 */
export const AuditOutcomeSchema = z.enum(['success', 'failure'])
export type AuditOutcome = z.infer<typeof AuditOutcomeSchema>

/** 操作人类型：human（本人）/ agent（继承其 Computer owner 身份）/ anonymous（未能解析身份）。 */
export const AuditActorTypeSchema = z.enum(['human', 'agent', 'anonymous'])
export type AuditActorType = z.infer<typeof AuditActorTypeSchema>

/** 审计值：服务端源头白名单只允许原始值与一层原始值数组，不允许嵌套对象。 */
const AuditScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])
export const AuditFieldsSchema = z.record(
  z.string(),
  z.union([AuditScalarSchema, z.array(AuditScalarSchema)]),
)
export type AuditFields = z.infer<typeof AuditFieldsSchema>

/** audit/list 返回的一条审计记录（对应 server auditEvents 整行）。 */
export const AuditEventSchema = z.object({
  id: z.number().int().positive(),
  createdAt: z.number().int(),
  actorType: AuditActorTypeSchema,
  actorUserId: z.number().int().positive().nullable(),
  actorAgentId: z.number().int().positive().nullable(),
  actorTaskId: z.number().int().positive().nullable(),
  actorName: z.string().nullable(),
  action: z.string(),
  targetType: z.string(),
  targetId: z.string().nullable(),
  targetName: z.string().nullable(),
  outcome: AuditOutcomeSchema,
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  sourceIp: z.string().nullable(),
  before: AuditFieldsSchema.nullable(),
  after: AuditFieldsSchema.nullable(),
  requestId: z.string().nullable(),
})
export type AuditEvent = z.infer<typeof AuditEventSchema>

/** audit/list 查询参数；与 server auditListParams 对齐，只发需要筛选的字段。 */
export const AuditListParamsSchema = z.object({
  actorUserId: z.number().int().positive().optional(),
  actorAgentId: z.number().int().positive().optional(),
  action: z.string().min(1).max(200).optional(),
  targetType: z.string().min(1).max(120).optional(),
  targetId: z.string().min(1).max(200).optional(),
  outcome: AuditOutcomeSchema.optional(),
  from: z.number().int().min(0).optional(),
  to: z.number().int().min(0).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
})
export type AuditListParams = z.infer<typeof AuditListParamsSchema>

export const AuditListResponseSchema = z.object({
  items: z.array(AuditEventSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  total: z.number().nullable(),
})
export type AuditListResponse = z.infer<typeof AuditListResponseSchema>

/** audit/methods 返回的一条动作目录项；domain 为服务端审计域。 */
export const AuditMethodEntrySchema = z.object({
  method: z.string(),
  domain: z.string(),
  targetType: z.string(),
})
export type AuditMethodEntry = z.infer<typeof AuditMethodEntrySchema>

/** audit/methods 响应：筛选目录的唯一来源（服务端 AUDITED_METHODS）。 */
export const AuditMethodsResponseSchema = z.object({
  actions: z.array(AuditMethodEntrySchema),
  targetTypes: z.array(z.string()),
})
export type AuditMethodsResponse = z.infer<typeof AuditMethodsResponseSchema>

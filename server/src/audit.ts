import { eq } from 'drizzle-orm'
import { account } from './audit-methods/account.js'
import { credential } from './audit-methods/credential.js'
import { device } from './audit-methods/device.js'
import { repo } from './audit-methods/repo.js'
import { system } from './audit-methods/system.js'
import type { ServerOrm } from './db/database.js'
import { agents, auditEvents, computers, programTokens, users } from './db/schema.js'
import { RpcError } from './errors.js'
import { mapPostgresError } from './postgres-errors.js'
import type { HandlerCtx } from './rpc.js'
import type { TaskTransaction } from './task-events.js'

/** 审计保留期：365 天（远超《网络安全法》不少于六个月的下限）。 */
export const AUDIT_RETENTION_DAYS = 365
const ERROR_MESSAGE_MAX_LENGTH = 200

/** 值是原始值或原始值数组；不允许嵌套对象（源头白名单，见提案 3.4.2）。 */
export type AuditScalar = string | number | boolean | null
export type AuditFields = Record<string, AuditScalar | AuditScalar[]>
export type AuditActor =
  | { type: 'user'; userId: number; name: string | null; programTokenId?: number }
  | {
      type: 'agent'
      agentId: number
      ownerUserId: number
      taskId: number | null
      name: string | null
    }
  | { type: 'anonymous' }

export interface AuditEventInput {
  action: string
  targetType: string
  targetId: number | string | null
  targetName?: string | null
  actor: AuditActor
  outcome?: 'success' | 'failure'
  errorCode?: string
  errorMessage?: string
  sourceIp?: string | null
  before?: AuditFields | null
  after?: AuditFields | null
  requestId?: string
}

export interface AuditFailureInfo {
  targetId?: number | string | null
  targetName?: string | null
  actor?: AuditActor
}

export interface AuditMethod {
  method: string
  targetType: string
  /** 失败是否也写审计；成功写入由 handler 负责。 */
  failureAudited: boolean
  /** 成功写入条件：由所属 handler 判定；返回 false 则本次不写成功审计。S1 不填。 */
  writeCondition?: (params: Record<string, unknown>) => boolean
  /** 失败钩子从 params 取 targetId 的字段名；默认 'id'。 */
  targetIdParam?: string
  /** 特殊 method 的失败 actor/target 提取；绝不抛错（钩子 fail-open）。 */
  failureExtract?: (
    ctx: HandlerCtx,
    params: Record<string, unknown>,
  ) => Promise<AuditFailureInfo | null>
}
export interface ExcludedMethod {
  method: string
  reason: string
}
/**
 * 非 RPC 的治理动作：只写成功审计，不参与失败钩子。
 * 登记后才会进入 audit/methods 筛选目录；不登记则审计页无法按该动作筛选。
 */
export interface ManualAuditAction {
  action: string
  targetType: string
  reason: string
}
export interface AuditDomain {
  audited: readonly AuditMethod[]
  excluded: readonly ExcludedMethod[]
  manual?: readonly ManualAuditAction[]
}

export type AuditDomainName = 'account' | 'device' | 'repo' | 'credential' | 'system'

/** 域顺序即筛选目录的展示顺序（account → device → repo → credential → system）。 */
const DOMAINS: readonly { readonly domain: AuditDomainName; readonly methods: AuditDomain }[] = [
  { domain: 'account', methods: account },
  { domain: 'device', methods: device },
  { domain: 'repo', methods: repo },
  { domain: 'credential', methods: credential },
  { domain: 'system', methods: system },
]
export const AUDIT_METHODS: {
  audited: readonly AuditMethod[]
  excluded: readonly ExcludedMethod[]
} = {
  audited: DOMAINS.flatMap(({ methods }) => [...methods.audited]),
  excluded: DOMAINS.flatMap(({ methods }) => [...methods.excluded]),
}
export const AUDITED_METHODS: ReadonlyMap<string, AuditMethod> = new Map(
  AUDIT_METHODS.audited.map((entry) => [entry.method, entry]),
)

export const MANUAL_AUDIT_ACTIONS: readonly (ManualAuditAction & {
  domain: AuditDomainName
})[] = DOMAINS.flatMap(({ domain, methods }) =>
  (methods.manual ?? []).map((entry) => ({ ...entry, domain })),
)

/** 审计筛选目录的一条动作：audit/methods 的唯一真源。 */
export interface AuditMethodCatalogEntry {
  method: string
  domain: AuditDomainName
  targetType: string
}

export interface AuditMethodCatalog {
  actions: AuditMethodCatalogEntry[]
  targetTypes: string[]
}

/** 仅暴露 audited 的 method/domain/targetType；域顺序 + 域内声明顺序，targetTypes 升序去重。 */
export function listAuditMethodCatalog(): AuditMethodCatalog {
  const actions = DOMAINS.flatMap(({ domain, methods }) => [
    ...methods.audited.map((entry) => ({
      method: entry.method,
      domain,
      targetType: entry.targetType,
    })),
    ...(methods.manual ?? []).map((entry) => ({
      method: entry.action,
      domain,
      targetType: entry.targetType,
    })),
  ])
  const targetTypes = [...new Set(actions.map((entry) => entry.targetType))].sort((left, right) =>
    left.localeCompare(right),
  )
  return { actions, targetTypes }
}

/** 审计写失败的专用错误：识别“审计自身失败”，避免被当成业务失败再记一条。 */
export class AuditWriteError extends Error {
  readonly code = 'AuditWriteFailed'
  constructor(cause: unknown) {
    super('Audit write failed')
    this.name = 'AuditWriteError'
    this.cause = cause
  }
}

function actorColumns(actor: AuditActor): {
  actorUserId: number | null
  actorAgentId: number | null
  actorTaskId: number | null
  actorProgramTokenId: number | null
  actorName: string | null
} {
  if (actor.type === 'user')
    return {
      actorUserId: actor.userId,
      actorAgentId: null,
      actorTaskId: null,
      actorProgramTokenId: actor.programTokenId ?? null,
      actorName: actor.name,
    }
  if (actor.type === 'agent')
    return {
      actorUserId: actor.ownerUserId,
      actorAgentId: actor.agentId,
      actorTaskId: actor.taskId,
      actorProgramTokenId: null,
      actorName: actor.name,
    }
  return {
    actorUserId: null,
    actorAgentId: null,
    actorTaskId: null,
    actorProgramTokenId: null,
    actorName: null,
  }
}

function truncateErrorMessage(message: string | undefined): string | null {
  if (message === undefined) return null
  return message.length > ERROR_MESSAGE_MAX_LENGTH
    ? message.slice(0, ERROR_MESSAGE_MAX_LENGTH)
    : message
}

function toRow(input: AuditEventInput) {
  const outcome = input.outcome ?? 'success'
  const actor = actorColumns(input.actor)
  return {
    createdAt: Date.now(),
    actorType: input.actor.type,
    ...actor,
    action: input.action,
    targetType: input.targetType,
    targetId:
      input.targetId === null || input.targetId === undefined ? null : String(input.targetId),
    targetName: input.targetName ?? null,
    outcome,
    errorCode: outcome === 'failure' ? (input.errorCode ?? null) : null,
    errorMessage: outcome === 'failure' ? truncateErrorMessage(input.errorMessage) : null,
    sourceIp: input.sourceIp ?? null,
    before: input.before ?? null,
    after: input.after ?? null,
    requestId: input.requestId ?? null,
  }
}

/** 只把发生变化（且本次提供了新值）的标量字段写进 before/after；类型原样保留（null 记 null）。 */
export function putChanged(
  before: AuditFields,
  after: AuditFields,
  key: string,
  prev: AuditScalar,
  next: AuditScalar | undefined,
): void {
  if (next === undefined || prev === next) return
  before[key] = prev
  after[key] = next
}

export async function recordAudit(tx: TaskTransaction, input: AuditEventInput): Promise<void> {
  try {
    await tx.insert(auditEvents).values(toRow(input))
  } catch (error) {
    throw new AuditWriteError(error)
  }
}

export async function recordAuditStandalone(
  orm: ServerOrm,
  input: AuditEventInput,
  options: { dedupe?: boolean } = {},
): Promise<void> {
  try {
    const row = toRow(input)
    if (options.dedupe) await orm.insert(auditEvents).values(row).onConflictDoNothing()
    else await orm.insert(auditEvents).values(row)
  } catch (error) {
    throw new AuditWriteError(error)
  }
}

export async function resolveAuditActor(ctx: HandlerCtx): Promise<AuditActor | null> {
  if (ctx.humanPrincipal) {
    const [row] = await ctx.deps.db.orm
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, ctx.humanPrincipal.userId))
      .limit(1)
    const programTokenId = ctx.humanPrincipal.programTokenId
    if (programTokenId === undefined)
      return { type: 'user', userId: ctx.humanPrincipal.userId, name: row?.displayName ?? null }
    // 程序令牌：actorName 写"令牌名（程序）"，actorUserId 仍是授权人，另记令牌 id。
    const [token] = await ctx.deps.db.orm
      .select({ name: programTokens.name })
      .from(programTokens)
      .where(eq(programTokens.id, programTokenId))
      .limit(1)
    return {
      type: 'user',
      userId: ctx.humanPrincipal.userId,
      name: token ? `${token.name}（程序）` : '程序令牌',
      programTokenId,
    }
  }
  if (ctx.agentPrincipal) {
    const [row] = await ctx.deps.db.orm
      .select({ name: agents.name, ownerUserId: computers.ownerUserId })
      .from(agents)
      .innerJoin(computers, eq(computers.id, agents.computerId))
      .where(eq(agents.id, ctx.agentPrincipal.agentId))
      .limit(1)
    if (!row || row.ownerUserId === null) return null
    return {
      type: 'agent',
      agentId: ctx.agentPrincipal.agentId,
      ownerUserId: row.ownerUserId,
      taskId: ctx.agentPrincipal.taskId,
      name: row.name,
    }
  }
  return null
}

/** handler 成功审计用：解析不到 actor 即 fail-closed（提案 3.3 规则 4）。 */
export async function requireAuditActor(ctx: HandlerCtx): Promise<AuditActor> {
  const actor = await resolveAuditActor(ctx)
  if (!actor) throw new RpcError('InternalError', '审计操作者不可用')
  return actor
}

/** 限流拒绝与参数错误不写审计（限流拒绝见记忆 #112）。 */
const FAILURE_AUDIT_SKIPPED_CODES = new Set<string>(['InvalidParams', 'TooManyRequests'])

function defaultTargetId(contract: AuditMethod, params: Record<string, unknown>): string | null {
  const value = params[contract.targetIdParam ?? 'id']
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/**
 * dispatch 失败钩子的唯一入口：独立事务、fail-open。
 * 只覆盖 dispatch 内（assertRepoReadScope 403 与 handler 失败）；审计自身失败不再记业务失败。
 */
export async function recordAuditFailure(
  ctx: HandlerCtx,
  method: string,
  params: Record<string, unknown>,
  error: unknown,
): Promise<void> {
  const contract = AUDITED_METHODS.get(method)
  if (!contract?.failureAudited) return
  if (error instanceof AuditWriteError) {
    console.error(`[audit] rid=${ctx.requestId} method=${method} 审计自身失败，跳过 failure 记录`)
    return
  }
  const mapped = mapPostgresError(error)
  if (!(mapped instanceof RpcError)) return
  if (FAILURE_AUDIT_SKIPPED_CODES.has(mapped.code)) return
  try {
    const info = contract.failureExtract ? await contract.failureExtract(ctx, params) : null
    const actor = info?.actor ?? (await resolveAuditActor(ctx)) ?? { type: 'anonymous' }
    const targetId =
      info?.targetId === undefined ? defaultTargetId(contract, params) : info.targetId
    await recordAuditStandalone(ctx.deps.db.orm, {
      action: method,
      targetType: contract.targetType,
      targetId,
      targetName: info?.targetName ?? null,
      actor,
      outcome: 'failure',
      errorCode: mapped.code,
      errorMessage: mapped.message,
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
  } catch (auditError) {
    console.error(`[audit] rid=${ctx.requestId} method=${method} failure 审计写入失败`, auditError)
  }
}

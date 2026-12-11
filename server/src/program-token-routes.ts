import { randomBytes } from 'node:crypto'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit, recordAuditStandalone, requireAuditActor } from './audit.js'
import {
  sql as db,
  IdSchema,
  objectNotFound,
  parse,
  type Register,
  stamp,
} from './business-shared.js'
import { programTokens } from './db/schema.js'
import { sha256 } from './hash.js'
import { mapPostgresError } from './postgres-errors.js'
import { type HandlerCtx, type HumanPrincipal, RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'

const PROGRAM_TOKEN_PREFIX = 'bcpt'

function principal(ctx: HandlerCtx): HumanPrincipal {
  if (!ctx.humanPrincipal)
    throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  return ctx.humanPrincipal
}

/** 令牌值：`bcpt.<id>.<43 字符 secret>`；前缀与 id 都不落库。 */
function formatToken(id: number, secret: string): string {
  return `${PROGRAM_TOKEN_PREFIX}.${id}.${secret}`
}

const programTokenCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ name: z.string().trim().min(1).max(100) }), raw)
  const me = principal(ctx)
  const orm = db(ctx)
  const auditActor = await requireAuditActor(ctx)
  const name = p.name.trim()
  const [duplicate] = await orm
    .select({ id: programTokens.id })
    .from(programTokens)
    .where(
      and(
        eq(programTokens.ownerUserId, me.userId),
        isNull(programTokens.revokedAt),
        sql`lower(${programTokens.name}) = ${name.toLowerCase()}`,
      ),
    )
    .limit(1)
  if (duplicate)
    throw new RpcError('ObjectAlreadyExists', '同名程序令牌已存在', {
      objectType: 'programToken',
    })
  const secret = randomBytes(32).toString('base64url')
  // 建令牌与审计同一事务：审计写失败不留无审计的令牌；同名并发由唯一索引兜底并映射成 409。
  const row = await orm
    .transaction(async (tx) => {
      const [created] = await tx
        .insert(programTokens)
        .values({
          ownerUserId: me.userId,
          name,
          secretHash: sha256(secret),
          secretEnc: ctx.deps.secretBox.seal(SECRET_AAD.programTokensSecret, secret),
          createdAt: stamp(),
        })
        .returning()
      if (!created) throw new RpcError('InternalError', '程序令牌创建失败')
      await recordAudit(tx, {
        action: 'programToken/create',
        targetType: 'programToken',
        targetId: Number(created.id),
        targetName: String(created.name),
        actor: auditActor,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return created
    })
    .catch((error: unknown) => {
      throw mapPostgresError(error)
    })
  return {
    id: Number(row.id),
    name: String(row.name),
    token: formatToken(Number(row.id), secret),
    createdAt: Number(row.createdAt),
  }
}

const programTokenList: RpcHandler = async (ctx) => {
  const me = principal(ctx)
  const rows = await db(ctx)
    .select({
      id: programTokens.id,
      name: programTokens.name,
      lastUsedAt: programTokens.lastUsedAt,
      createdAt: programTokens.createdAt,
    })
    .from(programTokens)
    .where(and(eq(programTokens.ownerUserId, me.userId), isNull(programTokens.revokedAt)))
    .orderBy(asc(programTokens.createdAt), asc(programTokens.id))
  return {
    items: rows.map((row) => ({
      id: Number(row.id),
      name: String(row.name),
      lastUsedAt: row.lastUsedAt === null ? null : Number(row.lastUsedAt),
      createdAt: Number(row.createdAt),
    })),
  }
}

/** 唯一明文出口：按需解密 secret，拼回 `bcpt.<id>.<secret>`；每次写审计，不记录令牌值。 */
const programTokenReveal: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const me = principal(ctx)
  const orm = db(ctx)
  const auditActor = await requireAuditActor(ctx)
  const [row] = await orm
    .select()
    .from(programTokens)
    .where(and(eq(programTokens.id, p.id), eq(programTokens.ownerUserId, me.userId)))
    .limit(1)
  if (!row || row.revokedAt !== null) objectNotFound('programToken', p.id)
  const secret = ctx.deps.secretBox.open(SECRET_AAD.programTokensSecret, String(row.secretEnc))
  await recordAuditStandalone(orm, {
    action: 'programToken/reveal',
    targetType: 'programToken',
    targetId: Number(row.id),
    targetName: String(row.name),
    actor: auditActor,
    after: {},
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return {
    id: Number(row.id),
    name: String(row.name),
    token: formatToken(Number(row.id), secret),
  }
}

const programTokenRevoke: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const me = principal(ctx)
  const orm = db(ctx)
  const auditActor = await requireAuditActor(ctx)
  return orm.transaction(async (tx) => {
    // 不加行锁：写本身带谓词（属于自己 + 未撤销），并发时只有一个请求真正写入并写审计。
    const revokedAt = stamp()
    const [revoked] = await tx
      .update(programTokens)
      .set({ revokedAt })
      .where(
        and(
          eq(programTokens.id, p.id),
          eq(programTokens.ownerUserId, me.userId),
          isNull(programTokens.revokedAt),
        ),
      )
      .returning({ id: programTokens.id, name: programTokens.name })
    if (revoked) {
      await recordAudit(tx, {
        action: 'programToken/revoke',
        targetType: 'programToken',
        targetId: Number(revoked.id),
        targetName: String(revoked.name),
        actor: auditActor,
        before: { revokedAt: null },
        after: { revokedAt },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return { id: Number(revoked.id), revokedAt }
    }
    // 未命中：已撤销的按现值返回 200（幂等）；不存在或不属于自己 → 404。
    const [row] = await tx
      .select()
      .from(programTokens)
      .where(and(eq(programTokens.id, p.id), eq(programTokens.ownerUserId, me.userId)))
      .limit(1)
    if (!row) objectNotFound('programToken', p.id)
    return { id: Number(row.id), revokedAt: Number(row.revokedAt) }
  })
}

export function registerProgramTokenRoutes(register: Register) {
  register('programToken/create', programTokenCreate)
  register('programToken/list', programTokenList)
  register('programToken/reveal', programTokenReveal)
  register('programToken/revoke', programTokenRevoke)
}

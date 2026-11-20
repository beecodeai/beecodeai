import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { recordAudit } from './audit.js'
import { sql as db, stamp as now, parse, type Register } from './business-shared.js'
import { computerSafeColumns } from './computer-columns.js'
import { issueComputerEnrollmentCode } from './computer-enrollment.js'
import { encodeDaemonInstallConfig } from './daemon-install-config.js'
import { computers } from './db/schema.js'
import { BootstrapCodeSchema } from './human-auth.js'
import { findClaimableOwner } from './owner-provisioning.js'
import { resolveInstallOrigin } from './request-origin.js'
import { RpcError, type RpcHandler } from './rpc.js'

function parseBootstrapCode(raw: unknown): string {
  const result = BootstrapCodeSchema.safeParse(raw)
  if (!result.success)
    throw new RpcError('BootstrapCodeInvalid', result.error.issues[0]?.message ?? '登录码无效')
  return result.data
}

/**
 * 未认领时用登录码换预创建电脑的 daemon 安装配置：签发既有的 12 位注册码，
 * 返回标准 a 形态配置串。enroll、认证层与 daemon 都不需要为这个场景改动。
 */
const daemonInstallConfig: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ bootstrapCode: z.unknown() }), raw)
  const bootstrapCode = parseBootstrapCode(p.bootstrapCode)
  const orm = db(ctx)

  // 与 health 同一判据：还有可认领超管才允许；认领后两个入口一起关闭。
  const owner = await findClaimableOwner(orm)
  if (!owner) throw new RpcError('SystemAlreadyInitialized', '系统已完成初始化')
  const active = await ctx.deps.humanAuth.activeBootstrapCode()
  if (active === null || bootstrapCode !== active)
    throw new RpcError('BootstrapCodeInvalid', '登录码无效')

  const time = now()
  const issued = await orm.transaction(async (tx) => {
    const rows = await tx
      .select(computerSafeColumns)
      .from(computers)
      .where(and(eq(computers.ownerUserId, owner.id), isNull(computers.deletedAt)))
      .orderBy(asc(computers.id))
      .limit(2)
    // 预创建只有一台；不是恰好一台就不猜，交给登录后的 installConfig。
    if (rows.length !== 1)
      throw new RpcError('ComputerNotFound', '管理员电脑不存在', undefined, 404)
    const [computer] = await tx
      .select(computerSafeColumns)
      .from(computers)
      .where(eq(computers.id, rows[0]!.id))
      .for('update')
      .limit(1)
    if (!computer) throw new RpcError('ComputerNotFound', '管理员电脑不存在', undefined, 404)
    const result = await issueComputerEnrollmentCode(tx, computer, time, ctx.deps.secretBox)
    await recordAudit(tx, {
      action: 'bootstrap/daemonInstallConfig',
      targetType: 'computer',
      targetId: computer.id,
      targetName: computer.name,
      actor: { type: 'anonymous' },
      after: { issued: true },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return { computerId: computer.id, ...result }
  })

  return {
    ...encodeDaemonInstallConfig({
      serverUrl: resolveInstallOrigin(ctx.requestOrigin, ctx.deps.internalUrl, ctx.deps.publicUrl),
      computerId: issued.computerId,
      enrollmentCode: issued.enrollmentCode,
    }),
    expiresAt: issued.expiresAt,
  }
}

export function registerBootstrapRoutes(register: Register): void {
  register('bootstrap/daemonInstallConfig', daemonInstallConfig)
}

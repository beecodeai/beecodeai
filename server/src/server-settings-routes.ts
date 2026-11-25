import { z } from 'zod'
import { recordAudit, requireAuditActor } from './audit.js'
import { parse, type Register } from './business-shared.js'
import { serverSettings } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { readServerSettings, SERVER_SETTINGS_ID } from './server-settings.js'

/**
 * 服务器级产品设置的读写入口，仅超级管理员可用（认证层的 superadmin 档）。
 *
 * 目前只有“运行统计”一个开关：写一行 serverSettings，并在同一事务里记审计。
 */

const updateSchema = z.object({ reportUsageStats: z.boolean() })

const getSettings: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  return readServerSettings(ctx.deps.db.orm)
}

const updateSettings: RpcHandler = async (ctx, raw) => {
  const input = parse(updateSchema, raw)
  if (!ctx.humanPrincipal) throw new RpcError('PermissionDenied', '需要超级管理员权限')
  const actor = await requireAuditActor(ctx)
  const updatedAt = Date.now()
  const updatedByUserId = ctx.humanPrincipal.userId
  await ctx.deps.db.orm.transaction(async (tx) => {
    await tx
      .insert(serverSettings)
      .values({
        id: SERVER_SETTINGS_ID,
        reportUsageStats: input.reportUsageStats,
        updatedAt,
        updatedByUserId,
      })
      .onConflictDoUpdate({
        target: serverSettings.id,
        set: { reportUsageStats: input.reportUsageStats, updatedAt, updatedByUserId },
      })
    await recordAudit(tx, {
      action: 'serverSettings/update',
      targetType: 'serverSetting',
      targetId: SERVER_SETTINGS_ID,
      actor,
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
      after: { reportUsageStats: input.reportUsageStats },
    })
  })
  return { reportUsageStats: input.reportUsageStats, updatedAt }
}

export function registerServerSettingsRoutes(register: Register): void {
  register('serverSettings/get', getSettings)
  register('serverSettings/update', updateSettings)
}

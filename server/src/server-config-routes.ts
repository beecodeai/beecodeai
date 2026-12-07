import { z } from 'zod'
import { recordAudit, recordAuditStandalone, requireAuditActor } from './audit.js'
import { parse, type Register } from './business-shared.js'
import { GITEA_URL_KEY, validateGiteaBaseUrl } from './gitea-config.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import {
  applyServerConfigPlan,
  isGiteaConfigKey,
  listServerConfigs,
  logServerConfigClear,
  normalizeServerConfigValue,
  planServerConfigUpdate,
  readServerConfigRows,
  receiptsFor,
  type ServerConfigUpdateEntry,
  USAGE_STATS_CONFIG_KEY,
} from './server-config.js'

/**
 * 运行时远程配置的读写入口。
 *
 * `list` 回传每个键的真实值（`kind=secret` 只要求界面默认掩码显示）；`update` 的每个
 * 条目只有三种合法形状：写 `{key,value}`、清 `{key,clear:true}`、或缺席（不修改）。
 * 空串既不是"清除"也不是合法值。不做额外防御（Boss 决定）。
 */

const entrySchema = z
  .object({
    key: z.string().min(1).max(120),
    value: z.string().optional(),
    clear: z.literal(true).optional(),
  })
  .superRefine((entry, ctx) => {
    if ((entry.value === undefined) === (entry.clear === undefined))
      ctx.addIssue({
        code: 'custom',
        message: '每个条目必须是 {key,value} 或 {key,clear:true} 之一',
      })
  })

const updateSchema = z.object({ entries: z.array(entrySchema).min(1).max(32) })
const listSchema = z.object({ group: z.enum(['search', 'gitea', 'usage']).optional() })

/**
 * 审计的 after：清除记 clear；运行统计这个键额外记规范化后的值（产品开关不是密钥），
 * 其它键保持只记 set/clear，不把密钥值写进审计。
 */
function auditAfter(entry: ServerConfigUpdateEntry): Record<string, string> {
  if ('clear' in entry) return { action: 'clear' }
  if (entry.key === USAGE_STATS_CONFIG_KEY) {
    return {
      action: 'set',
      value: normalizeServerConfigValue(entry.key, entry.value) ?? entry.value,
    }
  }
  return { action: 'set' }
}

const listConfig: RpcHandler = async (ctx, raw) => {
  const input = parse(listSchema, raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'user') throw new RpcError('PermissionDenied', '仅用户账号可以读取服务器配置')
  // 实际返回的分组：省略 group 时固定是 search（与 listServerConfigs 的默认值同源）。
  const group = input.group ?? 'search'
  const rows = await readServerConfigRows(ctx.deps.db.orm, ctx.deps.secretBox)
  // 读取密钥留痕：只记读取范围，不记任何值（value / inheritedValue / issuer）。
  // 写失败 fail-closed：审计缺失时不把密钥交出去（与 credential/reveal 同口径）。
  await recordAuditStandalone(ctx.deps.db.orm, {
    action: 'serverConfig/list',
    targetType: 'serverConfig',
    targetId: group,
    actor: await requireAuditActor(ctx),
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return {
    ...listServerConfigs(rows, process.env, group),
    issuer: ctx.deps.publicUrl,
  }
}

const updateConfig: RpcHandler = async (ctx, raw) => {
  const input = parse(updateSchema, raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'user' || author.id === null)
    throw new RpcError('PermissionDenied', '仅用户账号可以更新服务器配置')
  const byUserId = author.id
  const entries = input.entries as ServerConfigUpdateEntry[]
  const now = Date.now()
  const plan = planServerConfigUpdate(entries, now)
  if (!plan.ok) throw new RpcError('InvalidParams', `服务器配置更新被拒绝：${plan.reason}`)
  // Gitea 地址同时被 OIDC 拿去拼 redirect_uri：保存时就挡住非法值（clear 不校验）。
  for (const entry of entries) {
    if ('value' in entry && entry.key === GITEA_URL_KEY) {
      const issue = validateGiteaBaseUrl(entry.value)
      if (issue) throw new RpcError('gitea_config_incomplete', issue)
    }
  }
  const actor = await requireAuditActor(ctx)
  // 审计与配置写入同一事务（A 类 fail-closed）：逐 entry 只记 set/clear，绝不记 value。
  const result = await applyServerConfigPlan(ctx.deps.db.orm, plan, byUserId, ctx.deps.secretBox, {
    recordEntry: async (tx, entry) => {
      await recordAudit(tx, {
        action: 'serverConfig/update',
        targetType: 'serverConfig',
        targetId: entry.key,
        actor,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
        after: auditAfter(entry),
      })
    },
  })
  // 提交成功后立刻让搜索服务重读配置：APP 改完立即生效，无需重启。
  await ctx.deps.search.reloadConfig()
  // Git 配置变更后作废缓存的 OIDC provider：保存 client 凭据后不重启即生效。
  if (entries.some((entry) => isGiteaConfigKey(entry.key))) {
    ctx.deps.oidc.reloadConfig()
    // 同步 worker 未配置时按 5 分钟档轮询；配置保存后立即切回 10 秒档并开始消费。
    ctx.deps.giteaSyncWorker.wake()
  }
  // 清空操作的 console 日志；auditEvents 留痕已在上面的同事务里完成。
  logServerConfigClear(
    plan.entries
      .filter((entry) => 'clear' in entry)
      .map((entry) => ({ key: entry.key, byUserId, at: plan.at })),
  )
  return { items: receiptsFor(plan.entries, result) }
}

export function registerServerConfigRoutes(register: Register): void {
  register('serverConfig/list', listConfig)
  register('serverConfig/update', updateConfig)
}

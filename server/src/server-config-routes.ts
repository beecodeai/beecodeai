import { z } from 'zod'
import { recordAudit, resolveAuditActor } from './audit.js'
import { parse, type Register } from './business-shared.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import {
  applyServerConfigPlan,
  listServerConfigs,
  logServerConfigClear,
  planServerConfigUpdate,
  readServerConfigRows,
  receiptsFor,
  type ServerConfigUpdateEntry,
} from './server-config.js'

/**
 * 运行时远程配置的读写入口。
 *
 * `list` 回传每个键的真实值（`kind=secret` 只要求界面默认掩码显示）；`update` 的每个
 * 条目只有三种合法形状：写 `{key,value}`、清 `{key,clear:true}`、或缺席（不修改）。
 * 空串既不是"清除"也不是合法值。不做额外防御（Boss 决定）。
 */

const entrySchema = z.union([
  z.object({ key: z.string().min(1).max(120), value: z.string() }).strict(),
  z.object({ key: z.string().min(1).max(120), clear: z.literal(true) }).strict(),
])

const updateSchema = z.object({ entries: z.array(entrySchema).min(1).max(32) }).strict()

const listConfig: RpcHandler = async (ctx, raw) => {
  parse(z.object({}).strict(), raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'human')
    throw new RpcError('PermissionDenied', 'Only Human may read Server configuration')
  const rows = await readServerConfigRows(ctx.deps.db.orm, ctx.deps.secretBox)
  return listServerConfigs(rows, process.env)
}

const updateConfig: RpcHandler = async (ctx, raw) => {
  const input = parse(updateSchema, raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'human' || author.id === null)
    throw new RpcError('PermissionDenied', 'Only Human may update Server configuration')
  const byUserId = author.id
  const entries = input.entries as ServerConfigUpdateEntry[]
  const now = Date.now()
  const plan = planServerConfigUpdate(entries, now)
  if (!plan.ok) throw new RpcError('InvalidParams', `Server config update rejected: ${plan.reason}`)
  const actor = await resolveAuditActor(ctx)
  if (!actor) throw new RpcError('InternalError', 'Audit actor could not be resolved')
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
        after: { action: 'clear' in entry ? 'clear' : 'set' },
      })
    },
  })
  // 提交成功后立刻让搜索服务重读配置：APP 改完立即生效，无需重启。
  await ctx.deps.search.reloadConfig()
  // 清空操作的 console 日志；auditEvents 留痕已在上面的同事务里完成。
  logServerConfigClear(
    entries
      .filter((entry) => 'clear' in entry)
      .map((entry) => ({ key: entry.key, byUserId, at: plan.at })),
  )
  return { items: receiptsFor(entries, result) }
}

export function registerServerConfigRoutes(register: Register): void {
  register('serverConfig/list', listConfig)
  register('serverConfig/update', updateConfig)
}

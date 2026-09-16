import { z } from 'zod'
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
 * `list` 永不回读密钥；`update` 的每个条目只有三种合法形状：写 `{key,value}`、
 * 清 `{key,clear:true}`、或缺席（不修改）。空串既不是"清除"也不是合法值。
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
  const rows = await readServerConfigRows(ctx.deps.db.orm)
  return listServerConfigs(rows, process.env)
}

const updateConfig: RpcHandler = async (ctx, raw) => {
  const input = parse(updateSchema, raw)
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'human' || author.id === null)
    throw new RpcError('PermissionDenied', 'Only Human may update Server configuration')
  const byUserId = author.id
  const entries = input.entries as ServerConfigUpdateEntry[]
  const rows = await readServerConfigRows(ctx.deps.db.orm)
  const now = Date.now()
  const plan = planServerConfigUpdate(entries, { rows, env: process.env }, now)
  if (!plan.ok) throw new RpcError('InvalidParams', `Server config update rejected: ${plan.reason}`)
  const result = await applyServerConfigPlan(ctx.deps.db.orm, plan, byUserId)
  // 提交成功后立刻让搜索服务重读配置：APP 改完立即生效，无需重启。
  await ctx.deps.search.reloadConfig()
  // 审计日志只在事务提交成功之后写，且只含键与操作者。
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

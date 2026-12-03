import { RRule } from 'rrule'
import { RpcError } from './rpc.js'

/** 重复任务的默认智能体：1 个（兼任执行/审查）或 2 个（顺序即角色），不能重复。 */
export function assertRecurringAgentSelection(ids: readonly number[]): void {
  const unique = [...new Set(ids)]
  if (unique.length !== ids.length)
    throw new RpcError('InvalidParams', '同一个智能体不能同时占执行者和审查者')
  if (unique.length === 0)
    throw new RpcError('InvalidParams', '重复任务需要选择默认智能体')
  if (unique.length > 2)
    throw new RpcError('InvalidParams', '默认智能体最多一个执行者和一个审查者')
}

export function recurringCursor(input: {
  enabled: boolean
  recurrenceRule: string | null
  dtstart: number | null
}): number | null {
  if (!input.enabled) return null
  if (input.recurrenceRule === null && input.dtstart === null) return null
  if (input.recurrenceRule === null || input.dtstart === null)
    throw new RpcError('InvalidParams', '定时重复任务必须提供 recurrenceRule 和 dtstart')
  try {
    const rule = new RRule({
      ...RRule.parseString(input.recurrenceRule),
      dtstart: new Date(input.dtstart),
    })
    return rule.after(new Date(input.dtstart - 1), false)?.getTime() ?? null
  } catch {
    throw new RpcError('InvalidParams', 'RRULE 无效')
  }
}

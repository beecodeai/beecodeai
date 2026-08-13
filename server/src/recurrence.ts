import rrule from 'rrule'
import { RpcError } from './rpc.js'

const { RRule } = rrule
export function recurringCursor(input: {
  enabled: boolean
  recurrenceRule: string | null
  dtstart: number | null
}): number | null {
  if (!input.enabled) return null
  if (!input.recurrenceRule || input.dtstart === null)
    throw new RpcError('InvalidParams', 'Recurring Task requires recurrence_rule and dtstart')
  try {
    const rule = new RRule({
      ...RRule.parseString(input.recurrenceRule),
      dtstart: new Date(input.dtstart),
    })
    return rule.after(new Date(input.dtstart - 1), false)?.getTime() ?? null
  } catch {
    throw new RpcError('InvalidParams', 'Invalid RRULE')
  }
}

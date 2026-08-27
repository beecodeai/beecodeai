import rrule from 'rrule'
import { RpcError } from './rpc.js'

const { RRule } = rrule
export function recurringCursor(input: {
  enabled: boolean
  recurrenceRule: string | null
  dtstart: number | null
}): number | null {
  if (!input.enabled) return null
  if (input.recurrenceRule === null && input.dtstart === null) return null
  if (input.recurrenceRule === null || input.dtstart === null)
    throw new RpcError(
      'InvalidParams',
      'Scheduled recurring Task requires recurrenceRule and dtstart',
    )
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

export function nextRecurringOccurrence(
  recurrenceRule: string,
  dtstart: number,
  after: number,
): number | null {
  try {
    return (
      new RRule({
        ...RRule.parseString(recurrenceRule),
        dtstart: new Date(dtstart),
      })
        .after(new Date(after), false)
        ?.getTime() ?? null
    )
  } catch {
    throw new RpcError('InvalidParams', 'Invalid RRULE')
  }
}

export interface RecurringConfiguration {
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  recurringAgentIds: number[]
  nextRunAt: number | null
}

export function normalizeRecurringConfiguration(input: {
  isRecurring: boolean
  recurrenceRule: string | null
  dtstart: number | null
  recurringAgentIds: number[]
}): RecurringConfiguration {
  if (!input.isRecurring)
    return {
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      recurringAgentIds: [],
      nextRunAt: null,
    }
  const recurringAgentIds = [...new Set(input.recurringAgentIds)]
  if (recurringAgentIds.length === 0)
    throw new RpcError('InvalidParams', 'Recurring Task requires an Agent')
  return {
    isRecurring: true,
    recurrenceRule: input.recurrenceRule,
    dtstart: input.dtstart,
    recurringAgentIds,
    nextRunAt: recurringCursor({
      enabled: true,
      recurrenceRule: input.recurrenceRule,
      dtstart: input.dtstart,
    }),
  }
}

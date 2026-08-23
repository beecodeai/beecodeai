import { z } from 'zod'

export const taskEventsResponse = z
  .object({
    items: z.array(
      z
        .object({
          id: z.number(),
          authorId: z.number().nullable(),
          authorType: z.string(),
          content: z.string().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough()

function eventRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

export function maxEventSeq(events: unknown[]): number {
  return events.reduce<number>(
    (max, value) => Math.max(max, Number(eventRecord(value)?.seq ?? 0)),
    0,
  )
}

export function hasCompletedTurn(events: unknown[], sessionId: number, afterSeq: number): boolean {
  return events.some((value) => {
    const event = eventRecord(value)
    const data = eventRecord(event?.data)
    return (
      event?.sessionId === sessionId &&
      Number(event.seq) > afterSeq &&
      event.type === 'turn-ended' &&
      data?.outcome === 'completed'
    )
  })
}

export function hasSessionTerminal(events: unknown[], sessionId: number, reason: string): boolean {
  return events.some((value) => {
    const event = eventRecord(value)
    const data = eventRecord(event?.data)
    return (
      event?.sessionId === sessionId && event.type === 'session-terminal' && data?.reason === reason
    )
  })
}

export function hasInterruptedResult(
  events: unknown[],
  sessionId: number,
  afterSeq: number,
): boolean {
  return events.some((value) => {
    const event = eventRecord(value)
    const data = eventRecord(event?.data)
    return (
      event?.sessionId === sessionId &&
      Number(event.seq) > afterSeq &&
      event.type === 'SDKMessage' &&
      data?.type === 'result' &&
      data.terminal_reason === 'aborted_streaming'
    )
  })
}

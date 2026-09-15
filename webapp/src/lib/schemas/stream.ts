import { z } from 'zod'
import type { SDKMessage } from './messages'

const RelayIdentitySchema = z.object({
  type: z.string().min(1),
  sessionId: z.number().int().positive().safe(),
  seq: z.number().int().positive().finite(),
  data: z.unknown(),
})

/** Runtime relay contract keeps unknown event payloads intact for visible diagnosis. */
export const SessionRelayEventSchema = RelayIdentitySchema.passthrough()
export type SessionRelayEvent = z.infer<typeof SessionRelayEventSchema>

export type StreamEventSDKMessage = {
  type: 'SDKMessage'
  data: SDKMessage
  sessionId: number
  seq: number
}

export type StreamEventSessionTerminated = {
  type: 'SessionTerminated'
  data: {
    reason: 'dead' | 'closed'
    closeCause?: string
    error?: { code: string; message: string }
  }
  sessionId: number
  seq: number
}

/** turn 生命周期事实：只用于客户端记账/诊断，不渲染。 */
export type StreamEventTurnStarted = {
  type: 'TurnStarted'
  data: { type: 'TurnStarted'; turnId: number }
  sessionId: number
  seq: number
}

export type StreamEventTurnEnded = {
  type: 'TurnEnded'
  data: { type: 'TurnEnded'; outcome: 'completed' | 'turn-error'; turnId?: number }
  sessionId: number
  seq: number
}

export type StreamEventUserPrompt = {
  type: 'UserPrompt'
  data: { text: string }
  sessionId: number
  seq: number
}

/** Known events plus future relay event types with validated routing identity. */
export type StreamEvent =
  | StreamEventSDKMessage
  | StreamEventSessionTerminated
  | StreamEventTurnStarted
  | StreamEventTurnEnded
  | StreamEventUserPrompt
  | SessionRelayEvent

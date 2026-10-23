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
  timestamp?: number
}

export type StreamEventSessionTerminated = {
  type: 'SessionTerminated'
  data: {
    reason: 'dead' | 'closed'
    closeCause?: string
    notice?: string
    error?: { code: string; message: string }
  }
  sessionId: number
  seq: number
  timestamp?: number
}

/** turn 生命周期事实：TurnStarted 只记账，TurnEnded 渲染成时间线标记（#886）。 */
export type StreamEventTurnStarted = {
  type: 'TurnStarted'
  data: { type: 'TurnStarted'; turnId: number }
  sessionId: number
  seq: number
  timestamp?: number
}

export type StreamEventTurnEnded = {
  type: 'TurnEnded'
  data: {
    type: 'TurnEnded'
    outcome: 'completed' | 'turn-error'
    turnId?: number
    interrupted?: boolean
    errorMessage?: string
  }
  sessionId: number
  seq: number
  timestamp?: number
}

/** 后台子代理活跃性：开始/结束各一条，渲染成时间线事件。 */
export type StreamEventSubagentActivity = {
  type: 'SubagentActivityChanged'
  data: { type: 'SubagentActivityChanged'; active: boolean }
  sessionId: number
  seq: number
  timestamp?: number
}

export type StreamEventUserPrompt = {
  type: 'UserPrompt'
  data: { text: string }
  sessionId: number
  seq: number
  timestamp?: number
}

/** Known events plus future relay event types with validated routing identity. */
export type StreamEvent =
  | StreamEventSDKMessage
  | StreamEventSessionTerminated
  | StreamEventTurnStarted
  | StreamEventTurnEnded
  | StreamEventSubagentActivity
  | StreamEventUserPrompt
  | SessionRelayEvent

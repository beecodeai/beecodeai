/** HTTP/SSE representation of one normalized Message Store event. */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { BufferEvent, SequencedEvent } from './buffer'

export type SessionMessageEvent =
  | { sessionId: number; seq: number; timestamp?: number; type: 'SDKMessage'; data: SDKMessage }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'SessionTerminated'
      data: {
        reason: 'dead' | 'closed'
        closeCause?: string
        error?: { code: string; message: string }
      }
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'turn-ended'
      data: import('./message-projector').TurnEndedFact
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'session-terminal'
      data: import('./message-projector').SessionTerminalFact
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'UserPrompt'
      data: { text: string }
    }

export function bufferEventToSessionMessageEvent(
  event: BufferEvent,
  sessionId: number,
  seq: number,
  timestamp?: number,
): SessionMessageEvent | null {
  const base = { sessionId, seq, ...(timestamp === undefined ? {} : { timestamp }) }
  switch (event.kind) {
    case 'sdk':
      return { ...base, type: 'SDKMessage', data: event.data }
    case 'terminal':
      return {
        ...base,
        type: 'SessionTerminated',
        data: {
          reason: event.reason,
          ...(event.closeCause === undefined ? {} : { closeCause: event.closeCause }),
          ...(event.error
            ? {
                error: { code: event.error.code, message: event.error.message },
              }
            : {}),
        },
      }
    case 'control_fact':
      return event.data.type === 'turn-ended'
        ? { ...base, type: 'turn-ended', data: event.data }
        : { ...base, type: 'session-terminal', data: event.data }
    case 'user_prompt':
      if (typeof event.data.text !== 'string') throw new TypeError('Invalid user_prompt event')
      return { ...base, type: 'UserPrompt', data: event.data }
  }
}

export function sequencedEventToSessionMessageEvent(
  event: SequencedEvent,
): SessionMessageEvent | null {
  return bufferEventToSessionMessageEvent(event.event, event.sessionId, event.seq, event.timestamp)
}

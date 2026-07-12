/**
 * Stream event serialization — v4.2
 *
 * 将 SessionStreamBuffer 的 BufferEvent / SequencedEvent 转换为 StreamEvent 对象。
 * 输出的 StreamEvent 携带 sessionId + seq（自包含），
 * WS 帧只需 `{ type: 'session-event', event }` 即可。
 *
 * 出口用 StreamEventSchema.parse() 自校验，捕获 daemon 自构造 bug。
 */

import type { StreamEvent } from './schemas/stream'
import { StreamEventSchema } from './schemas/stream'
import type { BufferEvent, SequencedEvent } from './session/buffer'

/** 将 BufferEvent 转换为携带 sessionId/seq 的 stream event 对象 */
export function bufferEventToStreamEvent(
  event: BufferEvent,
  sessionId: string,
  seq: number,
): StreamEvent | null {
  const base = { sessionId, seq }

  if (event.kind === 'sdk') {
    return StreamEventSchema.parse({ ...base, type: 'SDKMessage', data: event.data }) as StreamEvent
  }

  if (event.kind === 'terminal') {
    const data: { reason: 'dead' | 'closed'; error?: { code: string; message: string } } = {
      reason: event.reason,
    }
    if (event.error) {
      data.error = { code: event.error.code, message: event.error.message }
    }
    return StreamEventSchema.parse({
      ...base,
      type: 'SessionTerminated' as const,
      data,
    }) as StreamEvent
  }

  if (event.kind === 'user_prompt') {
    return StreamEventSchema.parse({ ...base, type: 'UserPrompt', data: event.data }) as StreamEvent
  }

  return null
}

/** 将 SequencedEvent 转换为携带 sessionId/seq 的 stream event 对象 */
export function sequencedEventToStreamEvent(event: SequencedEvent): StreamEvent | null {
  return bufferEventToStreamEvent(event.event, event.sessionId, event.seq)
}
